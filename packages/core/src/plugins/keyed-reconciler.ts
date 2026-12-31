import type { Context } from '../context/Context'
import type { ContextLogger } from '../logging/LoggerService'
import { configValueEqual } from '../services/config/immutable'
import type { EffectsScope } from '../services/effects/EffectsService'

type RunningStatus<T> =
	| Readonly<{ state: 'ready'; summary?: T }>
	| Readonly<{ state: 'degraded'; code?: string; message: string; summary?: T }>
	| Readonly<{ state: 'error'; code?: string; message: string }>

export type ReconciledItemStatus<TSummary = unknown> = (
	| RunningStatus<TSummary>
	| Readonly<{ state: 'starting' }>
	| Readonly<{ state: 'disabled'; summary?: TSummary }>
) &
	Readonly<{ updatedAt: number }>

export class KeyedItemUnavailableError extends Error {
	override readonly name = 'KeyedItemUnavailableError'
	constructor(
		readonly reconciler: string,
		readonly id: string,
		readonly code: 'not_found' | 'starting' | 'disabled' | 'error' | 'disposed',
		readonly status?: ReconciledItemStatus,
	) {
		super(`Item ${id} in ${reconciler} is unavailable (${code}).`)
	}
}

export type ReconcileReport = Readonly<{
	started: readonly string[]
	restarted: readonly string[]
	removed: readonly string[]
	unchanged: readonly string[]
	failed: readonly Readonly<{ id: string; code?: string; message: string }>[]
}>

export interface KeyedItemContext<TSummary> {
	readonly id: string
	readonly signal: AbortSignal
	readonly effects: EffectsScope
	readonly logger: ContextLogger
	setStatus(next: RunningStatus<TSummary>): void
}

export interface KeyedReconcilerOptions<TSpec, THandle, TSummary = unknown> {
	readonly name: string
	readonly equals?: (prev: TSpec, next: TSpec) => boolean
	readonly run: (
		id: string,
		spec: TSpec,
		itemCtx: KeyedItemContext<NoInfer<TSummary>>,
	) => Promise<
		| Readonly<{ state: 'ready'; handle: THandle; summary?: TSummary }>
		| Readonly<{ state: 'disabled'; summary?: TSummary }>
		| Extract<RunningStatus<TSummary>, { state: 'error' }>
	>
}

export interface KeyedReconciler<TSpec, THandle, TSummary = unknown> {
	reconcile(
		desired: Readonly<Record<string, TSpec>> | ReadonlyMap<string, TSpec>,
		options?: Readonly<{ signal?: AbortSignal }>,
	): Promise<ReconcileReport>
	retry(
		id: string,
		options?: Readonly<{ signal?: AbortSignal }>,
	): Promise<ReconciledItemStatus<TSummary> | undefined>
	ids(): readonly string[]
	get(id: string): THandle | undefined
	require(id: string): THandle
	status(id: string): ReconciledItemStatus<TSummary> | undefined
	snapshot(): Readonly<Record<string, ReconciledItemStatus<TSummary>>>
	subscribe(listener: () => void): () => void
}

type Attempt<THandle, TSummary> = {
	controller: AbortController
	effects: EffectsScope
	drift?: RunningStatus<TSummary>
	resource?: { handle: THandle }
	draining?: Promise<void>
}

type Entry<TSpec, THandle, TSummary> = {
	wanted?: { spec: TSpec }
	version: number
	settled: number
	status: ReconciledItemStatus<TSummary>
	attempt?: Attempt<THandle, TSummary>
	task?: Promise<void>
}

/** Converge independent runtime resources within the lifetime of a Plugin or Part. */
export function createKeyedReconciler<TSpec, THandle, TSummary = unknown>(
	ctx: Context,
	options: KeyedReconcilerOptions<TSpec, THandle, TSummary>,
): KeyedReconciler<TSpec, THandle, TSummary> {
	type Item = Entry<TSpec, THandle, TSummary>
	type Change = {
		id: string
		entry: Item
		target: Item['wanted']
		action: 'started' | 'restarted' | 'removed'
	}
	const entries = new Map<string, Item>()
	let wanted = new Map<string, Item>()
	const listeners = new Set<() => void>()
	const equals = options.equals ?? configValueEqual
	let disposed = false

	function emit() {
		for (const listener of listeners) {
			try {
				listener()
			} catch (error) {
				ctx.logger.error('Keyed reconciler {reconciler} listener failed.', {
					reconciler: options.name,
					error,
				})
			}
		}
	}

	function statusOf(
		status:
			| RunningStatus<TSummary>
			| { state: 'starting' }
			| { state: 'disabled'; summary?: TSummary },
	): ReconciledItemStatus<TSummary> {
		return Object.freeze({ ...status, updatedAt: Date.now() })
	}

	function withdraw(attempt: Attempt<THandle, TSummary> | undefined) {
		if (!attempt) return undefined
		attempt.resource = undefined
		return attempt.controller
	}

	function drain(attempt: Attempt<THandle, TSummary>) {
		withdraw(attempt)?.abort()
		return (attempt.draining ??= attempt.effects.dispose().catch((error) => {
			ctx.logger.error('Keyed reconciler {reconciler} item cleanup failed.', {
				reconciler: options.name,
				error,
			})
		}))
	}

	function publish(entry: Item, status: ReconciledItemStatus<TSummary>) {
		entry.status = status
		emit()
	}

	async function run(id: string, entry: Item, spec: TSpec, version: number) {
		const effects = ctx.effects.scope({ tag: options.name })
		const controller = new AbortController()
		const attempt: Attempt<THandle, TSummary> = { controller, effects }
		entry.attempt = attempt
		const current = () => !disposed && entry.version === version
		const itemLogger = ctx.logger.with({ reconciler: options.name, id })
		let result: Awaited<ReturnType<typeof options.run>>
		try {
			result = await options.run(id, spec, {
				id,
				signal: controller.signal,
				effects,
				logger: itemLogger,
				setStatus(next) {
					if (!current() || controller.signal.aborted) return
					attempt.drift = next
					if (next.state === 'error') {
						// Abort listeners can inspect the failure and synchronously request a retry.
						entry.status = statusOf(next)
						void drain(attempt)
						if (current()) emit()
					} else if (attempt.resource) {
						publish(entry, statusOf(next))
					}
				},
			})
		} catch (error) {
			if (!controller.signal.aborted) {
				itemLogger.error('Keyed reconciler {reconciler} item {id} failed to start.', { error })
			}
			result = { state: 'error', message: 'Item failed to start.' }
		}
		const drift = attempt.drift
		if (current() && !controller.signal.aborted && result.state === 'ready') {
			attempt.resource = { handle: result.handle }
			entry.settled = version
			publish(entry, statusOf(drift ?? { state: 'ready', summary: result.summary }))
			return
		}
		await drain(attempt)
		if (entry.attempt === attempt) entry.attempt = undefined
		if (!current()) return
		// setStatus() already recorded a running failure before aborting.
		if (drift?.state !== 'error' && result.state !== 'ready') publish(entry, statusOf(result))
	}

	function schedule(id: string, entry: Item): Promise<void> {
		return (entry.task ??= (async () => {
			await Promise.resolve()
			try {
				while (entry.settled !== entry.version || disposed) {
					const { attempt } = entry
					if (attempt) {
						await drain(attempt)
						entry.attempt = undefined
					}
					const { version, wanted: next } = entry
					if (disposed || !next) {
						entries.delete(id)
						return
					}
					try {
						await run(id, entry, next.spec, version)
					} catch {
						if (entry.version === version && !disposed) {
							publish(entry, statusOf({ state: 'error', message: 'Item failed to start.' }))
						}
					}
					entry.settled = version
				}
			} finally {
				entry.task = undefined
			}
		})())
	}

	function request({ id, entry, target, action }: Change) {
		entries.set(id, entry)
		entry.wanted = target
		const version = ++entry.version
		const controller = withdraw(entry.attempt)
		if (target) entry.status = statusOf({ state: 'starting' })
		return { id, entry, action, version, controller, done: schedule(id, entry) }
	}

	ctx.effects.defer(
		async () => {
			disposed = true
			wanted.clear()
			listeners.clear()
			for (const entry of entries.values()) withdraw(entry.attempt)?.abort()
			await Promise.all([...entries].map(([id, entry]) => schedule(id, entry)))
		},
		{ tag: options.name, phase: 'shutdown' },
	)

	function abortReason(signal: AbortSignal): unknown {
		return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
	}

	function awaitWithSignal(
		task: Promise<unknown>,
		signal: AbortSignal | undefined,
		onAbort: () => void,
	): Promise<void> {
		if (!signal) return task.then((): undefined => undefined)
		if (signal.aborted) {
			onAbort()
			return Promise.reject(abortReason(signal))
		}
		return new Promise<void>((resolve, reject) => {
			let settled = false
			const handleAbort = () => {
				if (settled) return
				settled = true
				onAbort()
				reject(abortReason(signal))
			}
			signal.addEventListener('abort', handleAbort, { once: true })
			void (async () => {
				try {
					await task
					if (settled) return
					settled = true
					signal.removeEventListener('abort', handleAbort)
					if (signal.aborted) reject(abortReason(signal))
					else resolve()
				} catch (error) {
					if (settled) return
					settled = true
					signal.removeEventListener('abort', handleAbort)
					reject(error)
				}
			})()
		})
	}

	return {
		async reconcile(desired, reconcileOptions) {
			const signal = reconcileOptions?.signal
			if (signal?.aborted) throw abortReason(signal)
			const report = {
				started: [] as string[],
				restarted: [] as string[],
				removed: [] as string[],
				unchanged: [] as string[],
				failed: [] as Array<{ id: string; code?: string; message: string }>,
			}
			if (disposed) return report
			const previous = wanted
			const next = new Map<string, Item>()
			const changes: Change[] = []
			const pending: Promise<void>[] = []
			for (const [id, spec] of desired instanceof Map ? desired : Object.entries(desired)) {
				const existing = entries.get(id)
				const entry = existing ?? {
					version: 0,
					settled: 0,
					status: statusOf({ state: 'starting' }),
				}
				next.set(id, entry)
				if (entry.wanted && equals(entry.wanted.spec, spec)) {
					report.unchanged.push(id)
					if (entry.task) pending.push(entry.task)
				} else {
					changes.push({
						id,
						entry,
						target: { spec },
						action: previous.has(id) ? 'restarted' : 'started',
					})
				}
			}
			for (const [id, entry] of previous) {
				if (!next.has(id)) changes.push({ id, entry, target: undefined, action: 'removed' })
			}
			// Compare the whole input before changing live items. Abort listeners can reenter.
			wanted = next
			const requests = changes.map(request)
			for (const { controller } of requests) controller?.abort()
			const order = [...next.keys()]
			if (requests.length > 0 || [...previous.keys()].some((id, index) => order[index] !== id))
				emit()
			await awaitWithSignal(
				Promise.all([...pending, ...requests.map(({ done }) => done)]),
				signal,
				() => {
					for (const { entry, version } of requests) {
						if (entry.version === version) withdraw(entry.attempt)?.abort()
					}
				},
			)
			for (const { id, entry, version, action } of requests) {
				if (entry.version !== version || disposed) continue
				if (action !== 'removed' && entry.status.state === 'error') {
					report.failed.push({ id, code: entry.status.code, message: entry.status.message })
				} else {
					report[action].push(id)
				}
			}
			return report
		},
		async retry(id, retryOptions) {
			const signal = retryOptions?.signal
			if (signal?.aborted) throw abortReason(signal)
			const entry = wanted.get(id)
			if (!entry?.wanted) return undefined
			const { done, controller, version } = request({
				id,
				entry,
				target: entry.wanted,
				action: 'restarted',
			})
			controller?.abort()
			emit()
			await awaitWithSignal(done, signal, () => {
				if (entry.version === version) withdraw(entry.attempt)?.abort()
			})
			return wanted.get(id)?.status
		},
		ids: () => [...wanted.keys()],
		get: (id) => wanted.get(id)?.attempt?.resource?.handle,
		require(id) {
			const entry = wanted.get(id)
			const resource = entry?.attempt?.resource
			if (resource) return resource.handle
			const status = entry?.status
			const state = status?.state
			const code = disposed
				? 'disposed'
				: state === 'disabled' || state === 'error'
					? state
					: entry
						? 'starting'
						: 'not_found'
			throw new KeyedItemUnavailableError(options.name, id, code, status)
		},
		status: (id) => wanted.get(id)?.status,
		snapshot: () =>
			Object.freeze(Object.fromEntries([...wanted].map(([id, entry]) => [id, entry.status]))),
		subscribe(listener) {
			if (!disposed) listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
	}
}
