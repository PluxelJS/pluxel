import type { Context } from '../context/Context'
import type { ContextLogger } from '../logging/LoggerService'
import { configValueEqual } from '../services/config/immutable'
import {
	EffectsService,
	type EffectGuard,
	type EffectsScope,
} from '../services/effects/EffectsService'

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
	): Promise<ReconcileReport>
	retry(id: string): Promise<ReconciledItemStatus<TSummary> | undefined>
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
	owner: EffectGuard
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
	const entries = new Map<string, Item>()
	let wanted = new Map<string, Item>()
	const listeners = new Set<() => void>()
	const equals = options.equals ?? configValueEqual
	let disposed = false

	function emit() {
		for (const listener of listeners) {
			try {
				listener()
			} catch {
				ctx.logger.error('Keyed reconciler listener failed.', { reconciler: options.name })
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

	function revoke(attempt: Attempt<THandle, TSummary>) {
		attempt.resource = undefined
		attempt.controller.abort()
	}

	function drain(attempt: Attempt<THandle, TSummary>) {
		revoke(attempt)
		return (attempt.draining ??= attempt.effects
			.dispose()
			.catch(() => {
				ctx.logger.error('Keyed reconciler item cleanup failed.', { reconciler: options.name })
			})
			.finally(() => attempt.owner.cancel()))
	}

	function publish(entry: Item, status: ReconciledItemStatus<TSummary>) {
		entry.status = status
		emit()
	}

	async function run(id: string, entry: Item, spec: TSpec, version: number) {
		const effects = new EffectsService(ctx)
		const controller = new AbortController()
		const attempt: Attempt<THandle, TSummary> = {
			controller,
			effects,
			owner: ctx.effects.own(effects, { tag: options.name }),
		}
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
						void drain(attempt)
						publish(entry, statusOf(next))
					} else if (attempt.resource) {
						publish(entry, statusOf(next))
					}
				},
			})
		} catch (error) {
			if (!controller.signal.aborted) {
				itemLogger.error('Keyed reconciler item failed to start.', { error })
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
		// Error drift was already published in setStatus() before aborting the run.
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

	function request(id: string, entry: Item, next: Item['wanted']) {
		entry.wanted = next
		const version = ++entry.version
		if (entry.attempt) revoke(entry.attempt)
		if (next) entry.status = statusOf({ state: 'starting' })
		return { id, entry, version, done: schedule(id, entry) }
	}

	ctx.effects.defer(
		async () => {
			disposed = true
			wanted.clear()
			listeners.clear()
			for (const entry of entries.values()) {
				if (entry.attempt) revoke(entry.attempt)
			}
			await Promise.all([...entries].map(([id, entry]) => schedule(id, entry)))
		},
		{ tag: options.name, phase: 'shutdown' },
	)

	return {
		async reconcile(desired) {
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
			const requests: Array<
				ReturnType<typeof request> & { action: 'started' | 'restarted' | 'removed' }
			> = []
			const pending: Promise<void>[] = []
			for (const [id, spec] of desired instanceof Map ? desired : Object.entries(desired)) {
				const existing = entries.get(id)
				const entry = existing ?? {
					version: 0,
					settled: 0,
					status: statusOf({ state: 'starting' }),
				}
				entries.set(id, entry)
				next.set(id, entry)
				if (entry.wanted && equals(entry.wanted.spec, spec)) {
					report.unchanged.push(id)
					if (entry.task) pending.push(entry.task)
				} else {
					requests.push({
						...request(id, entry, { spec }),
						action: previous.has(id) ? 'restarted' : 'started',
					})
				}
			}
			for (const [id, entry] of previous) {
				if (!next.has(id)) requests.push({ ...request(id, entry, undefined), action: 'removed' })
			}
			wanted = next
			const order = [...next.keys()]
			if (requests.length > 0 || [...previous.keys()].some((id, index) => order[index] !== id))
				emit()
			await Promise.all([...pending, ...requests.map(({ done }) => done)])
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
		async retry(id) {
			const entry = wanted.get(id)
			if (!entry?.wanted) return undefined
			const { done } = request(id, entry, entry.wanted)
			emit()
			await done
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
