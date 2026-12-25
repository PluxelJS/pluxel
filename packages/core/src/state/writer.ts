import type { Context, PluginContext } from '../context/Context'
import { assertCoreConfigObject } from '../context/core-config-object'
import {
	admitOwnerInvocation,
	releaseOwnerInvocation,
	type OwnerInvocationAdmission,
} from '../internal/owner-invocations'
import type { CoreDocumentStorage, HostPersistenceRetention } from '../storage/documents'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Store } from '../store'
import { StateCodec, sameState } from './codec'
import { StateError } from './error'
import { ManagedStore } from './managed-store'
import type {
	FlushStateOptions,
	OpenStateOptions,
	StateIdentity,
	StateInitial,
	StateService,
	StateStatus,
} from './types'

type Snapshot = { revision: number; text: string }
const openFields = new Set(['durable', 'schema', 'signal'])
const flushFields = new Set(['signal'])

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise
	if (signal.aborted) return Promise.reject(abortReason(signal))
	return new Promise<T>((resolve, reject) => {
		let settled = false
		const onAbort = () => {
			if (settled) return
			settled = true
			reject(abortReason(signal))
		}
		signal.addEventListener('abort', onAbort, { once: true })
		void (async () => {
			try {
				const value = await promise
				if (settled) return
				settled = true
				signal.removeEventListener('abort', onAbort)
				if (signal.aborted) reject(abortReason(signal))
				else resolve(value)
			} catch (error) {
				if (settled) return
				settled = true
				signal.removeEventListener('abort', onAbort)
				reject(error)
			}
		})()
	})
}

export class StoreWriter implements StateService {
	readonly identity: StateIdentity
	private store?: ManagedStore<unknown>
	private opening?: { result: Promise<Store<unknown>>; signal: AbortSignal; codec: StateCodec }
	private published = false
	private closing = false
	private disposal?: Promise<void>
	private revision = 0
	private savedRevision = 0
	private last?: Snapshot
	private pending?: Snapshot
	private saving?: Snapshot
	private inFlight?: Promise<void>
	private fault?: StateError
	private recovery?: { action: 'retry' | 'discard'; promise: Promise<void> }
	private recovered = false
	private outcome: 'confirmed' | 'unknown' = 'confirmed'
	private scheduled = false
	private unsubscribe?: () => void
	private reloadPending = false
	private reloading?: Promise<void>
	private retryRead?: ReturnType<typeof setTimeout>
	private reloadError?: unknown

	constructor(
		readonly ctx: PluginContext,
		private readonly documents: CoreDocumentStorage,
		private readonly retention: HostPersistenceRetention,
		private readonly file: string,
		private readonly maxBytes: number,
		private readonly claim: () => void,
		private readonly release: () => void,
	) {
		this.identity = Object.freeze({ kind: 'plugin', node: ctx.pluginInfo.nodeAddress })
		// Registration precedes the first open await, including an acquisition that resolves after stop.
		ctx.effects.defer(() => this.close(), { tag: 'StateStore', phase: 'final' })
	}

	open<T>(initial: StateInitial<T>, options?: OpenStateOptions<never>): Promise<Store<T>>
	open<TSchema extends StandardSchemaV1>(
		initial: StateInitial<StandardSchemaV1.InferInput<TSchema>>,
		options: OpenStateOptions<TSchema> & { readonly schema: TSchema },
	): Promise<Store<StandardSchemaV1.InferOutput<TSchema>>>
	open(initial: unknown, options: OpenStateOptions = {}): Promise<unknown> {
		assertCoreConfigObject(options, '[core.state] open options', openFields)
		const { durable, schema, signal } = options
		if (durable !== undefined && typeof durable !== 'boolean')
			throw new TypeError('[core.state] durable must be a boolean when specified.')
		if (schema !== undefined && typeof schema?.['~standard']?.validate !== 'function')
			throw new TypeError('[core.state] schema must implement Standard Schema.')
		if (signal !== undefined && !(signal instanceof AbortSignal))
			throw new TypeError('[core.state] signal must be an AbortSignal when specified.')
		if (signal?.aborted) return Promise.reject(abortReason(signal))
		if (this.opening && this.opening.codec.schema !== schema)
			throw new TypeError(
				'[core.state] This Plugin generation already opened with a different schema.',
			)
		if (durable === true && this.retention !== 'declared-durable')
			return Promise.reject(
				this.error(
					'durability_unavailable',
					`Opening this Store requires durable backing. Snapshot directory retention is ${this.retention}.`,
				),
			)
		if (this.opening) return this.openStore(undefined, signal)
		// Validate the first call synchronously before acquiring a writer or touching the backing.
		const codec = new StateCodec(this.identity, this.maxBytes, schema)
		const prepared = codec.prepare(initial)
		return this.openStore({ codec, prepared }, signal)
	}

	private openStore(
		first?: {
			codec: StateCodec
			prepared: ReturnType<StateCodec['prepare']>
		},
		callSignal?: AbortSignal,
	): Promise<Store<unknown>> {
		return runOperation(this.ctx, async (root, owner) => {
			if (callSignal?.aborted) throw abortReason(callSignal)
			this.assertUsable()
			// The first open can reenter from application validation, so confirm the schema at acquisition.
			if (first && this.opening && this.opening.codec.schema !== first.codec.schema)
				throw new TypeError(
					'[core.state] This Plugin generation already opened with a different schema.',
				)
			if (!this.opening) {
				const { codec, prepared } = first!
				const signal = owner ? AbortSignal.any([root.signal, owner.signal]) : root.signal
				this.claim()
				const result = Promise.resolve().then(() => this.restore(codec, prepared, signal))
				this.opening = { result, signal, codec }
			}
			const { result, signal } = this.opening
			const store = await awaitWithSignal(result, callSignal)
			signal.throwIfAborted()
			if (callSignal?.aborted) throw abortReason(callSignal)
			this.assertUsable()
			return store
		})
	}

	flush(options: FlushStateOptions = {}): Promise<void> {
		assertCoreConfigObject(options, '[core.state] flush options', flushFields)
		const { signal } = options
		if (signal !== undefined && !(signal instanceof AbortSignal))
			throw new TypeError('[core.state] signal must be an AbortSignal when specified.')
		if (signal?.aborted) return Promise.reject(abortReason(signal))
		return runOperation(this.ctx, async () => {
			if (signal?.aborted) throw abortReason(signal)
			this.assertUsable()
			if (!this.opening) throw this.error('not_open', 'Call open() before flush().')
			// A ready Store must capture synchronously: an already-resolved Promise still yields.
			let snapshot = this.last
			if (!snapshot) {
				await awaitWithSignal(this.opening.result, signal)
				this.assertUsable()
				snapshot = this.last!
			}
			this.enqueue(snapshot)
			await awaitWithSignal(this.waitFor(snapshot.revision), signal)
		})
	}

	/** The event host waits only for already-published dirty state. */
	async flushPending(): Promise<void> {
		if (this.published && !this.closing && !this.fault && this.last)
			await this.waitFor(this.last.revision)
	}

	/** A writer fault prevents publication of an otherwise prepared generation. */
	preparePublication(): void {
		if (this.opening && this.last && !this.closing) this.assertUsable()
	}

	/** Synchronous publication only enables the already-captured snapshot; IO runs in a microtask. */
	publish(): void {
		if (this.closing || this.fault) return
		this.published = true
		if (this.last) this.enqueue(this.last)
		this.schedule()
		if (this.last) queueMicrotask(() => this.observe())
	}

	status(): StateStatus {
		return Object.freeze({
			identity: this.identity,
			phase: this.fault
				? 'faulted'
				: this.closing
					? 'closed'
					: !this.last
						? 'opening'
						: this.published
							? 'active'
							: 'initializing',
			revision: this.revision,
			savedRevision: this.savedRevision,
			pendingRevision:
				this.pending?.revision ??
				this.saving?.revision ??
				(this.last && this.last.revision > this.savedRevision ? this.last.revision : undefined),
			outcome: this.outcome,
			...(this.fault || this.reloadError ? { error: this.fault ?? this.reloadError } : {}),
		})
	}

	recover(action: 'retry' | 'discard'): Promise<void> {
		if (!this.closing || !this.fault)
			return Promise.reject(
				this.error('writer_blocked', 'Stop the faulted Plugin before recovering its writer.'),
			)
		if (this.recovered)
			return Promise.reject(
				this.error('closed', 'This retired writer has already completed recovery.'),
			)
		if (this.recovery) {
			if (this.recovery.action !== action)
				return Promise.reject(
					this.error(
						'writer_blocked',
						'Another recovery action is already in progress for this writer.',
					),
				)
			return this.recovery.promise
		}
		// Install the single-flight before invoking backing IO. A completed old writer must
		// never perform a second write after its replacement has acquired the node.
		const promise = Promise.resolve().then(async (): Promise<void> => {
			try {
				await this.disposal?.catch((): undefined => undefined)
				await this.inFlight?.catch((): undefined => undefined)
				if (action === 'retry') {
					const snapshot = this.pending ?? this.saving ?? this.last
					if (!snapshot) throw this.fault
					await this.documents.put(this.file, snapshot.text)
				} else {
					const text = await this.documents.getText(this.file)
					if (text !== undefined) this.opening!.codec.decode(text)
				}
				this.recovered = true
				this.release()
				return undefined
			} finally {
				this.recovery = undefined
			}
		})
		this.recovery = { action, promise }
		return promise
	}

	private async restore(
		codec: StateCodec,
		initial: ReturnType<StateCodec['prepare']>,
		signal: AbortSignal,
	): Promise<Store<unknown>> {
		let sourceText: string | undefined
		try {
			await this.documents.requireWritable?.()
			sourceText = await this.documents.getText(this.file)
		} catch (cause) {
			signal.throwIfAborted()
			throw this.error(
				'restore_failed',
				'Cannot read writable Plugin state; source data has been preserved.',
				cause,
			)
		}
		// A withdrawn acquisition must not publish a snapshot or enable autosave.
		signal.throwIfAborted()
		const prepared = sourceText === undefined ? initial : codec.decode(sourceText)
		if (sourceText === undefined) this.revision = 1
		this.last = { revision: this.revision, text: prepared.text }
		const store = new ManagedStore(prepared.value, (next, previous) => {
			const { value, text } = codec.prepare(next)
			if (!Object.is(value, previous) && !this.closing && !this.fault) {
				this.last = { revision: ++this.revision, text }
				if (this.published) {
					this.enqueue(this.last)
					this.schedule()
				}
			}
			return value
		})
		this.store = store
		if (this.published) {
			this.enqueue(this.last)
			this.schedule()
			this.observe()
		}
		return store
	}

	private observe(): void {
		if (!this.documents.subscribe || this.unsubscribe || this.closing) return
		const changed = () => {
			if (this.closing || this.fault) return
			clearTimeout(this.retryRead)
			this.retryRead = undefined
			this.reloadPending = true
			this.reloadIfIdle()
		}
		try {
			this.unsubscribe = this.documents.subscribe(changed, {
				key: this.file,
				onError: (error) => this.reportReloadError(error),
			})
		} catch (error) {
			this.reportReloadError(error)
			return
		}
		// Catch a write between restore and subscription, including a push-only backend.
		changed()
	}

	private reloadIfIdle(): void {
		if (
			!this.reloadPending ||
			this.reloading ||
			this.inFlight ||
			this.pending ||
			this.fault ||
			this.closing
		)
			return
		this.reloadPending = false
		const revision = this.revision
		this.reloading = Promise.resolve()
			.then(() => this.readExternal(revision))
			.catch((error) => this.reportReloadError(error))
			.finally(() => {
				this.reloading = undefined
				this.reloadIfIdle()
			})
	}

	private async readExternal(revision: number): Promise<void> {
		let text: string | undefined
		try {
			text = await this.documents.getText(this.file)
		} catch (error) {
			if (this.closing || this.fault) return
			if (this.retryRead === undefined) this.reportReloadError(error)
			// A push backend may have sent its only notification. Retry the failed read
			// until confirmed; subsequent notifications supersede the timer.
			if (this.reloadPending) return
			clearTimeout(this.retryRead)
			this.retryRead = setTimeout(() => {
				this.reloadPending = true
				this.reloadIfIdle()
			}, 250)
			if (typeof this.retryRead === 'object' && 'unref' in this.retryRead) this.retryRead.unref()
			return
		}
		clearTimeout(this.retryRead)
		this.retryRead = undefined
		if (this.closing || this.fault) return
		if (this.inFlight || this.pending || this.revision !== revision) {
			this.reloadPending = true
			return
		}
		if (!this.reloadPending) this.applyExternal(text)
	}

	private reportReloadError(error: unknown): void {
		if (this.closing) return
		this.reloadError = error
		this.ctx.logger.error('Cannot reload State snapshot for {owner}', {
			owner: this.identity,
			error,
		})
	}

	private applyExternal(text: string | undefined): void {
		// An absent document has no replacement value for a running Store.
		if (text === undefined || text === this.last?.text) {
			this.reloadError = undefined
			return
		}
		const prepared = this.opening!.codec.decode(text)
		const store = this.store!
		this.reloadError = undefined
		if (sameState(prepared.value, store.state)) return
		this.savedRevision = ++this.revision
		this.last = { revision: this.revision, text: prepared.text }
		// A reentrant subscriber can record a newer local revision during this call.
		store.replaceExternal(prepared.value)
	}

	private enqueue(snapshot: Snapshot): void {
		if (this.saving && snapshot.revision <= this.saving.revision) return
		if (
			snapshot.revision > this.savedRevision &&
			(!this.pending || snapshot.revision >= this.pending.revision)
		)
			this.pending = snapshot
	}

	private schedule(): void {
		if (this.scheduled) return
		this.scheduled = true
		queueMicrotask(() => {
			this.scheduled = false
			if (this.published && !this.closing && !this.fault) this.startSave()
		})
	}

	private startSave(): void {
		if (this.inFlight || this.fault || !this.pending) return
		const snapshot = this.pending
		this.pending = undefined
		this.saving = snapshot
		this.inFlight = Promise.resolve().then(async () => {
			try {
				await this.documents.put(this.file, snapshot.text)
				this.savedRevision = snapshot.revision
			} catch (cause) {
				this.outcome = 'unknown'
				this.fail(
					this.error(
						'save_failed',
						'Snapshot save failed; outcome may be unknown. This writer is blocked until explicit recovery.',
						cause,
					),
				)
				this.pending ??= snapshot
				throw this.fault
			} finally {
				this.inFlight = undefined
				this.saving = undefined
				if (this.published && this.pending && !this.fault && !this.closing) this.schedule()
				this.reloadIfIdle()
			}
		})
		// Autosave failures are supervised here; explicit flush and shutdown still reject the same error.
		void this.inFlight.catch(() => {})
	}

	private async waitFor(revision: number): Promise<void> {
		while (this.savedRevision < revision) {
			if (this.fault) throw this.fault
			this.startSave()
			await this.inFlight
		}
	}

	private close(): Promise<void> {
		if (this.disposal) return this.disposal
		this.closing = true
		this.disposal = (async () => {
			await using _drain = { [Symbol.asyncDispose]: () => this.drain() }
			clearTimeout(this.retryRead)
			this.unsubscribe?.()
		})()
		return this.disposal
	}

	private async drain(): Promise<void> {
		try {
			await this.reloading
			await this.opening?.result.catch((): undefined => undefined)
			await this.inFlight?.catch((): undefined => undefined)
			if (this.fault) throw this.fault
			if (this.published && this.last) {
				this.enqueue(this.last)
				await this.waitFor(this.last.revision)
			} else {
				// Explicit init flush may already have committed. Later uncommitted candidates are discarded.
				await this.inFlight
				this.pending = undefined
			}
		} finally {
			if (!this.fault) this.release()
		}
	}

	private fail(error: StateError): void {
		if (this.fault) return
		this.fault = error
		this.ctx.logger.error(
			'State writer fault for {owner}; saved revision {savedRevision}, current revision {revision}',
			{
				owner: this.identity,
				savedRevision: this.savedRevision,
				revision: this.revision,
				error: this.fault,
			},
		)
	}

	private assertUsable(): void {
		if (this.closing) throw this.error('closed', 'This Plugin generation has withdrawn its writer.')
		if (this.fault) throw this.fault
	}

	private error(code: StateError['code'], message: string, cause?: unknown): StateError {
		return new StateError(code, message, this.identity, cause === undefined ? undefined : { cause })
	}
}

export async function runOperation<T>(
	ctx: Context,
	run: (root: OwnerInvocationAdmission, owner?: OwnerInvocationAdmission) => Promise<T>,
): Promise<T> {
	const root = admitOwnerInvocation(ctx.root)
	try {
		const owner = ctx === ctx.root ? undefined : admitOwnerInvocation(ctx)
		try {
			return await run(root, owner)
		} finally {
			if (owner) releaseOwnerInvocation(owner)
		}
	} finally {
		releaseOwnerInvocation(root)
	}
}
