import type { Context as PluxelContext } from '../../context/Context'
import { pinOwnerContext } from '../../context/owner-view'
import { EFFECTS_CHILD_SCOPE } from '../../internal/effects-child-scope'
import { attachErrorPartPath, EFFECTS_PART_PATH } from '../../internal/effects-part-path'

export type Cleanup = () => void | Promise<void>
/** A resource handle whose disposal settles via `.dispose()`, `[Symbol.asyncDispose]()`, or `[Symbol.dispose]()`. */
export type DisposableLike = { dispose: () => void | Promise<void> } | Disposable | AsyncDisposable

/** @internal Runtime check for any supported disposable handle (`.dispose()`, `AsyncDisposable`, or `Disposable`). */
export function isDisposableLike(value: unknown): value is DisposableLike {
	if (!value || typeof value !== 'object') return false
	return (
		typeof (value as { dispose?: unknown }).dispose === 'function' ||
		typeof (value as { [Symbol.asyncDispose]?: unknown })[Symbol.asyncDispose] === 'function' ||
		typeof (value as { [Symbol.dispose]?: unknown })[Symbol.dispose] === 'function'
	)
}

/** @internal Invoke the resource's disposal protocol (`.dispose()`, `[Symbol.asyncDispose]()`, or `[Symbol.dispose]()`). */
export function invokeDisposableLike(value: DisposableLike): void | PromiseLike<void> {
	if (typeof (value as { dispose?: unknown }).dispose === 'function') {
		return (value as { dispose(): void | Promise<void> }).dispose()
	}
	if (typeof (value as { [Symbol.asyncDispose]?: unknown })[Symbol.asyncDispose] === 'function') {
		return (value as AsyncDisposable)[Symbol.asyncDispose]()
	}
	return (value as Disposable)[Symbol.dispose]()
}
export type EffectsPhase = 'shutdown' | 'runtime' | 'final'

export type EffectsMeta = {
	tag?: string
	phase?: EffectsPhase
	critical?: boolean
}

export class EffectsDisposedError extends Error {
	override readonly name = 'EffectsDisposedError'
	readonly code = 'effects_disposed'
	constructor(message = 'Effects service is disposed') {
		super(message)
	}
}

export class EffectsFrozenError extends Error {
	override readonly name = 'EffectsFrozenError'
	readonly code = 'effects_frozen'
	constructor(message = 'Effects service is frozen (transaction in progress)') {
		super(message)
	}
}

const ServiceState = {
	LIVE: 0,
	DISPOSING: 1,
	DISPOSED: 2,
} as const
type ServiceState = (typeof ServiceState)[keyof typeof ServiceState]

const EntryKind = {
	CLEANUP: 0,
	DISPOSABLE: 1,
	RELEASE: 2,
} as const
type EntryKind = (typeof EntryKind)[keyof typeof EntryKind]

const EntryState = {
	ACTIVE: 0,
	RUNNING: 1,
	DONE: 2,
} as const
type EntryState = (typeof EntryState)[keyof typeof EntryState]

const PHASES: readonly EffectsPhase[] = ['shutdown', 'runtime', 'final'] as const
const DEFAULT_PHASE: EffectsPhase = 'runtime'
// Stack stores a "handle" = token * HANDLE_STRIDE + id, so id reuse is safe.
const HANDLE_ID_BITS = 20
const HANDLE_STRIDE = 2 ** HANDLE_ID_BITS
const HANDLE_COMPACTION_SLACK = 64

function isPromiseLike(x: unknown): x is PromiseLike<unknown> {
	return (
		!!x &&
		(typeof x === 'object' || typeof x === 'function') &&
		typeof (x as any).then === 'function'
	)
}

function normalizePhase(phase: EffectsPhase | undefined): EffectsPhase {
	return phase ?? DEFAULT_PHASE
}

function phaseIndex(phase: EffectsPhase): number {
	// Small fixed set; keep it branchy and fast.
	if (phase === 'shutdown') return 0
	if (phase === 'runtime') return 1
	return 2
}

function decodeHandle(handle: number): { id: number; token: number } {
	const id = handle % HANDLE_STRIDE
	const token = (handle - id) / HANDLE_STRIDE
	return { id, token }
}

interface EffectGuardHost {
	isActive(id: number, token: number): boolean
	cancel(id: number, token: number): void
	runMaybeAsync(id: number, token: number): void | Promise<void>
	runAsync(id: number, token: number): Promise<void>
}

export class EffectGuard {
	readonly #effects: EffectGuardHost
	readonly #id: number
	readonly #token: number

	constructor(effects: EffectGuardHost, id: number, token: number) {
		this.#effects = effects
		this.#id = id
		this.#token = token
	}

	get active(): boolean {
		return this.#effects.isActive(this.#id, this.#token)
	}

	cancel(): void {
		this.#effects.cancel(this.#id, this.#token)
	}

	dispose(): void | Promise<void> {
		return this.#effects.runMaybeAsync(this.#id, this.#token)
	}

	disposeAsync(): Promise<void> {
		return this.#effects.runAsync(this.#id, this.#token)
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.disposeAsync()
	}

	[Symbol.dispose](): void {
		const ret = this.dispose()
		if (ret) {
			// Sync disposal cannot await the cleanup. Keep the original result on the error.
			void ret.catch((): undefined => undefined)
			throw new Error('EffectGuard is async; use `await using` or `await guard.dispose()`.', {
				cause: ret,
			})
		}
	}
}

export type EffectAcquireFn<T> = () => T | Promise<T>
export type EffectReleaseFn<T> = (value: T) => void | Promise<void>

export interface Effects {
	defer(cleanup: Cleanup, meta?: EffectsMeta): EffectGuard
	/** Own a resource until this effects scope disposes or the returned guard releases it early. */
	own(disposable: DisposableLike, meta?: EffectsMeta): EffectGuard
	acquire<T>(
		acquire: EffectAcquireFn<T>,
		release: EffectReleaseFn<T>,
		meta?: EffectsMeta,
	): Promise<T>
	scope(meta?: EffectsMeta): EffectsScope
	/** Own registrations until callback settlement; nested transactions use tx, siblings reject.
	 * Await acquired work before returning. Closed tx views reject; tx.dispose() rolls back only its resources.
	 */
	transaction<R>(fn: (tx: Effects) => R | Promise<R>): Promise<R>
	dispose(): Promise<void>
}

export interface EffectsScope extends Effects {
	[Symbol.asyncDispose](): Promise<void>
}

class EffectsTxView implements Effects {
	constructor(
		private readonly impl: EffectsImpl,
		private readonly tx: TransactionState,
	) {}
	defer(cleanup: Cleanup, meta?: EffectsMeta): EffectGuard {
		return this.impl.defer(cleanup, meta, { tx: this.tx })
	}
	own(disposable: DisposableLike, meta?: EffectsMeta): EffectGuard {
		return this.impl.own(disposable, meta, { tx: this.tx })
	}
	acquire<T>(
		acquire: EffectAcquireFn<T>,
		release: EffectReleaseFn<T>,
		meta?: EffectsMeta,
	): Promise<T> {
		return this.impl.acquire(acquire, release, meta, { tx: this.tx })
	}
	scope(meta?: EffectsMeta): EffectsScope {
		return this.impl.scope(meta, { tx: this.tx })
	}
	transaction<R>(fn: (tx: Effects) => R | Promise<R>): Promise<R> {
		return this.impl.transaction(fn, this.tx)
	}
	dispose(): Promise<void> {
		return this.impl.disposeTransaction(this.tx)
	}
}

type TransactionState = {
	active: boolean
	parent?: TransactionState
	handles: [number[], number[], number[]]
	rollback?: Promise<void>
	rollingBack?: boolean
}
type RegisterOpts = { tx?: TransactionState }

class EffectsImpl implements Effects, EffectGuardHost {
	private state: ServiceState = ServiceState.LIVE
	private disposePromise: Promise<void> | null = null
	private readonly resolved: Promise<void> = Promise.resolve()
	private parentRegistration?: EffectGuard

	private activeTransaction: TransactionState | undefined
	private drainPhaseIndex: number | null = null

	private readonly stacks: [number[], number[], number[]] = [[], [], []]

	private nextId = 0
	private readonly freeIds: number[] = []
	private readonly tokenById: number[] = []

	private readonly kindById: EntryKind[] = []
	private readonly stateById: EntryState[] = []
	private readonly aById: unknown[] = []
	private readonly bById: unknown[] = []
	private readonly completionById: (PromiseWithResolvers<void> | undefined)[] = []
	private readonly metaById: (EffectsMeta | null)[] = []

	constructor(
		private readonly ctx: PluxelContext,
		opts?: { parent?: EffectsImpl; meta?: EffectsMeta; registerOpts?: RegisterOpts },
	) {
		if (opts?.parent) {
			this.parentRegistration = opts.parent.own(this, opts.meta, opts.registerOpts)
		}
	}

	isActive(id: number, token: number): boolean {
		return this.tokenById[id] === token && this.stateById[id] === EntryState.ACTIVE
	}

	private assertRegisterAllowed(opts?: RegisterOpts): void {
		if (this.state === ServiceState.DISPOSED) throw new EffectsDisposedError()
		if (opts?.tx && !opts.tx.active) throw new EffectsDisposedError('Effects transaction is closed')
		if (this.activeTransaction !== opts?.tx) throw new EffectsFrozenError()
	}

	private alloc(
		kind: EntryKind,
		a: unknown,
		b: unknown,
		meta: EffectsMeta | undefined,
		opts?: RegisterOpts,
	): EffectGuard {
		const id = this.freeIds.length > 0 ? (this.freeIds.pop() as number) : this.nextId++
		if (id >= HANDLE_STRIDE) {
			throw new Error(`Effects registry overflow: id=${id} exceeds HANDLE_STRIDE=${HANDLE_STRIDE}.`)
		}
		const nextToken = (this.tokenById[id] ?? 0) + 1
		this.tokenById[id] = nextToken

		this.kindById[id] = kind
		this.stateById[id] = EntryState.ACTIVE
		this.aById[id] = a
		this.bById[id] = b
		this.metaById[id] = meta ?? null

		const handle = nextToken * HANDLE_STRIDE + id
		const reqPhase = normalizePhase(meta?.phase)
		let pIdx = phaseIndex(reqPhase)
		const drainIdx = this.drainPhaseIndex
		if (drainIdx !== null && drainIdx !== undefined && pIdx < drainIdx) pIdx = drainIdx
		this.stacks[pIdx].push(handle)
		for (let tx = opts?.tx; tx; tx = tx.parent) tx.handles[pIdx].push(handle)

		return new EffectGuard(this, id, nextToken)
	}

	defer(cleanup: Cleanup, meta?: EffectsMeta, opts?: RegisterOpts): EffectGuard {
		this.assertRegisterAllowed(opts)
		return this.alloc(EntryKind.CLEANUP, cleanup, null, meta, opts)
	}

	own(disposable: DisposableLike, meta?: EffectsMeta, opts?: RegisterOpts): EffectGuard {
		this.assertRegisterAllowed(opts)
		return this.alloc(EntryKind.DISPOSABLE, disposable, null, meta, opts)
	}

	async acquire<T>(
		acquire: EffectAcquireFn<T>,
		release: EffectReleaseFn<T>,
		meta?: EffectsMeta,
		opts?: RegisterOpts,
	): Promise<T> {
		this.assertRegisterAllowed(opts)
		const value = await acquire()
		try {
			this.assertRegisterAllowed(opts)
			this.alloc(EntryKind.RELEASE, value, release, meta, opts)
		} catch (error) {
			try {
				await release(value)
			} catch (releaseError) {
				this.ctx.logger.error(
					meta?.tag ? 'effects acquire release error ({tag})' : 'effects acquire release error',
					{
						error: releaseError,
						tag: meta?.tag,
					},
				)
			}
			throw error
		}
		return value
	}

	scope(meta?: EffectsMeta, opts?: RegisterOpts, ownerCtx: PluxelContext = this.ctx): EffectsScope {
		this.assertRegisterAllowed(opts)
		// Child scopes are owned by default so parent disposal propagates.
		return new EffectsService(ownerCtx, { parent: this, meta, registerOpts: opts })
	}

	async transaction<R>(fn: (tx: Effects) => R | Promise<R>, parent?: TransactionState): Promise<R> {
		if (this.state !== ServiceState.LIVE) throw new EffectsDisposedError()
		this.assertRegisterAllowed({ tx: parent })
		const tx: TransactionState = { active: true, parent, handles: [[], [], []] }
		this.activeTransaction = tx
		try {
			const result = await fn(new EffectsTxView(this, tx))
			this.assertRegisterAllowed({ tx })
			return result
		} catch (error) {
			try {
				if (tx.active || tx.rollback) await this.disposeTransaction(tx)
			} catch (rollbackError) {
				throw new AggregateError(
					[error, rollbackError],
					'Effects transaction failed (rollback errors)',
					{
						cause: rollbackError,
					},
				)
			}
			throw error
		} finally {
			this.withdrawTransaction(tx)
			this.releaseTransaction(tx)
			tx.handles = [[], [], []]
		}
	}

	private withdrawTransaction(tx: TransactionState): void {
		if (!tx.active) return
		// An unawaited child must not outlive the callback that owns it.
		for (let current = this.activeTransaction; current; current = current.parent) {
			current.active = false
			if (current === tx) break
		}
		tx.active = false
	}

	private releaseTransaction(tx: TransactionState): void {
		for (let current = this.activeTransaction; current; current = current.parent) {
			if (current !== tx) continue
			this.activeTransaction =
				tx.parent && (tx.parent.active || tx.parent.rollingBack) ? tx.parent : undefined
			break
		}
	}

	disposeTransaction(tx: TransactionState): Promise<void> {
		if (tx.rollback) return tx.rollback
		if (!tx.active) return Promise.reject(new EffectsDisposedError('Effects transaction is closed'))
		this.withdrawTransaction(tx)
		tx.rollingBack = true
		tx.rollback = this.rollback(tx).finally(() => {
			tx.rollingBack = false
			this.releaseTransaction(tx)
		})
		return tx.rollback
	}

	private async rollback(tx: TransactionState): Promise<void> {
		const errors: unknown[] = []
		for (const stack of tx.handles) {
			while (stack.length > 0) {
				const handle = stack.pop() as number
				const { id, token } = decodeHandle(handle)
				if (!this.isPending(id, token)) continue
				try {
					await this.runAsync(id, token)
				} catch (e) {
					errors.push(e)
				}
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, 'Effects transaction rollback errors')
	}

	cancel(id: number, token: number): void {
		if (this.tokenById[id] !== token) return
		const st = this.stateById[id]
		if (st === EntryState.DONE || st === EntryState.RUNNING) return
		this.finish(id)
	}

	runMaybeAsync(id: number, token: number): void | Promise<void> {
		if (this.tokenById[id] !== token) return
		const st = this.stateById[id]
		if (st === EntryState.DONE) return
		if (st === EntryState.RUNNING) return this.completion(id).promise

		this.stateById[id] = EntryState.RUNNING
		let ret: unknown
		try {
			const kind = this.kindById[id]
			if (kind === EntryKind.CLEANUP) {
				ret = (this.aById[id] as Cleanup)()
			} else if (kind === EntryKind.DISPOSABLE) {
				ret = invokeDisposableLike(this.aById[id] as DisposableLike)
			} else {
				ret = (this.bById[id] as (v: unknown) => unknown)(this.aById[id])
			}
			if (isPromiseLike(ret)) {
				const completion = this.completion(id)
				void (async () => {
					try {
						await ret
						completion.resolve()
					} catch (error) {
						completion.reject(error)
					} finally {
						this.finish(id)
					}
				})()
				return completion.promise
			}
			this.completionById[id]?.resolve()
		} catch (error) {
			this.completionById[id]?.reject(error)
			this.finish(id)
			throw error
		}
		this.finish(id)
	}

	// Only asynchronous or reentrant disposal needs a promise.
	private completion(id: number) {
		return (this.completionById[id] ??= Promise.withResolvers<void>())
	}

	runAsync(id: number, token: number): Promise<void> {
		try {
			return this.runMaybeAsync(id, token) || this.resolved
		} catch (e) {
			return Promise.reject(e)
		}
	}

	private finish(id: number): void {
		this.stateById[id] = EntryState.DONE
		this.kindById[id] = EntryKind.CLEANUP
		this.aById[id] = null
		this.bById[id] = null
		this.completionById[id] = undefined
		this.metaById[id] = null
		this.freeIds.push(id)
		const maxHandles = HANDLE_COMPACTION_SLACK + 2 * (this.nextId - this.freeIds.length)
		this.compactHandles(this.stacks, maxHandles)
		for (let tx = this.activeTransaction; tx; tx = tx.parent) {
			this.compactHandles(tx.handles, maxHandles)
		}
	}

	private isPending(id: number, token: number): boolean {
		return this.tokenById[id] === token && this.stateById[id] !== EntryState.DONE
	}

	private compactHandles(stacks: readonly number[][], maxHandles: number): void {
		for (const stack of stacks) {
			if (stack.length <= maxHandles) continue
			let write = 0
			for (const handle of stack) {
				const { id, token } = decodeHandle(handle)
				// Keep running cleanup visible to concurrent drains and preserve LIFO order.
				if (this.isPending(id, token)) stack[write++] = handle
			}
			stack.length = write
		}
	}

	dispose(): Promise<void> {
		if (this.disposePromise) return this.disposePromise
		if (this.state === ServiceState.DISPOSED) return this.resolved

		this.state = ServiceState.DISPOSING
		for (let tx = this.activeTransaction; tx; tx = tx.parent) tx.active = false
		this.activeTransaction = undefined
		const parentRegistration = this.parentRegistration
		this.parentRegistration = undefined
		if (this.nextId === 0) {
			this.state = ServiceState.DISPOSED
			parentRegistration?.cancel()
			return this.resolved
		}
		const completion = Promise.withResolvers<void>()
		this.disposePromise = completion.promise
		// Cleanup can synchronously ask a second owner to drain this same scope.
		void (async () => {
			const errors: unknown[] = []
			try {
				for (let pIdx = 0; pIdx < PHASES.length; pIdx++) {
					this.drainPhaseIndex = pIdx
					const stack = this.stacks[pIdx]
					while (stack.length > 0) {
						const handle = stack.pop() as number
						const { id, token } = decodeHandle(handle)
						if (!this.isPending(id, token)) continue
						const meta = this.metaById[id]
						try {
							await this.runAsync(id, token)
						} catch (error) {
							const partPath = (
								meta as
									| (EffectsMeta & {
											[EFFECTS_PART_PATH]?: readonly string[]
									  })
									| null
							)?.[EFFECTS_PART_PATH]
							errors.push(partPath ? attachErrorPartPath(error, partPath) : error)
							this.ctx.logger.error(
								meta?.tag
									? 'effects dispose error ({phase}, {tag})'
									: 'effects dispose error ({phase})',
								{
									error,
									tag: meta?.tag,
									phase: PHASES[pIdx],
									critical: meta?.critical,
								},
							)
						}
					}
				}
			} finally {
				this.drainPhaseIndex = null
				this.state = ServiceState.DISPOSED
			}
			if (errors.length > 0) throw new AggregateError(errors, 'Effects dispose errors')
			// A rejected child stays owned so parent shutdown can report that failure as well.
			parentRegistration?.cancel()
		})().then(completion.resolve, completion.reject)

		return this.disposePromise
	}
}

export interface EffectsService {
	/** @internal Create a child scope whose diagnostics and nested registrations retain owner ctx. */
	[EFFECTS_CHILD_SCOPE](ctx: PluxelContext, meta?: EffectsMeta): EffectsScope
}

export class EffectsService implements EffectsScope {
	protected readonly impl: EffectsImpl
	constructor(
		public readonly ctx: PluxelContext,
		opts?: { parent?: EffectsImpl; meta?: EffectsMeta; registerOpts?: RegisterOpts },
	) {
		pinOwnerContext(this, ctx)
		this.impl = new EffectsImpl(ctx, opts)
	}

	defer(cleanup: Cleanup, meta?: EffectsMeta): EffectGuard {
		return this.impl.defer(cleanup, meta)
	}
	own(disposable: DisposableLike, meta?: EffectsMeta): EffectGuard {
		return this.impl.own(disposable, meta)
	}
	acquire<T>(
		acquire: EffectAcquireFn<T>,
		release: EffectReleaseFn<T>,
		meta?: EffectsMeta,
	): Promise<T> {
		return this.impl.acquire(acquire, release, meta)
	}
	scope(meta?: EffectsMeta): EffectsScope {
		return this.impl.scope(meta)
	}

	static {
		Object.defineProperty(EffectsService.prototype, EFFECTS_CHILD_SCOPE, {
			value(this: EffectsService, ctx: PluxelContext, meta?: EffectsMeta): EffectsScope {
				return this.impl.scope(meta, undefined, ctx)
			},
			configurable: true,
			writable: true,
		})
	}
	transaction<R>(fn: (tx: Effects) => R | Promise<R>): Promise<R> {
		return this.impl.transaction(fn)
	}
	dispose(): Promise<void> {
		return this.impl.dispose()
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose()
	}
}
