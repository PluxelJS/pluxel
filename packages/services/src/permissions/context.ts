import { requireRecord, requireText, type ScopeCodec, type ScopeValue } from './codec.ts'
import type { ScopeDef } from './definition.ts'
import { readScopeRef, requireLiveScope, type ScopeRecord } from './scope-key.ts'
import type { contextBrand, Perm } from './token.ts'

export interface ContextOptions {
	readonly scopes?: readonly Perm.ScopeEntry[]
	readonly signal?: AbortSignal
}

export interface ContextValues {
	readonly size: number
	at(index: number): { readonly ordinal: number; readonly value: ScopeValue }
	get(ordinal: number): ScopeValue | undefined
}

const contextIssuer = Symbol('Permission context issuer')
const getSignalAborted =
	typeof AbortSignal === 'function'
		? /* @__PURE__ */ Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get
		: undefined
const getSignalReason =
	typeof AbortSignal === 'function'
		? /* @__PURE__ */ Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')?.get
		: undefined
const emptyScopes: readonly Perm.ScopeResource[] = /* @__PURE__ */ Object.freeze([])
let scopeOf: (cell: ScopeCell) => ScopeRecord
let deferredDefOf: (cell: DeferredScopeCell) => ScopeDef<ScopeValue>
let deferredCodecOf: (cell: DeferredScopeCell) => ScopeCodec

export class ScopeCell {
	readonly #scope: ScopeRecord
	readonly ordinal: number

	constructor(
		scope: ScopeRecord,
		readonly value: ScopeValue,
	) {
		this.#scope = scope
		this.ordinal = scope.ordinal
	}

	static {
		scopeOf = (cell) => cell.#scope
	}
}

export class DeferredScopeCell {
	readonly #def: ScopeDef<ScopeValue>
	readonly #codec: ScopeCodec

	constructor(
		def: ScopeDef<ScopeValue>,
		codec: ScopeCodec,
		readonly value: ScopeValue,
	) {
		this.#def = def
		this.#codec = codec
	}

	static {
		deferredDefOf = (cell) => cell.#def
		deferredCodecOf = (cell) => cell.#codec
	}
}

export function createScopeCell(scope: ScopeRecord, value: ScopeValue): ScopeCell {
	return new ScopeCell(scope, value)
}

/** Most incoming events carry at most two dimensions. */
export class ScopeValues implements ContextValues {
	readonly size: number
	readonly hasDeferred: boolean
	readonly #owner: object | undefined
	readonly #first: ScopeCell | undefined
	readonly #second: ScopeCell | undefined
	readonly #rest: readonly ScopeCell[] | undefined
	readonly #deferred: readonly DeferredScopeCell[] | undefined
	#pending: boolean
	#byOrdinal: ReadonlyMap<number, ScopeValue> | undefined

	constructor(
		owner: object | undefined,
		first: ScopeCell | undefined,
		second: ScopeCell | undefined,
		rest: readonly ScopeCell[] | undefined,
		pending: boolean,
		deferred?: readonly DeferredScopeCell[] | undefined,
	) {
		this.#owner = owner
		this.#first = first
		this.#second = second
		this.#rest = rest
		this.#deferred = deferred && deferred.length > 0 ? deferred : undefined
		this.#pending = pending
		this.size = rest ? rest.length + 2 : second ? 2 : first ? 1 : 0
		this.hasDeferred = this.#deferred !== undefined
	}

	static {
		Object.freeze(this.prototype)
	}

	at(index: number): ScopeCell {
		if (index === 0) return this.#first!
		if (index === 1) return this.#second!
		return this.#rest![index - 2]!
	}

	get(ordinal: number): ScopeValue | undefined {
		const first = this.#first
		const second = this.#second
		const rest = this.#rest
		if (first?.ordinal === ordinal) return first.value
		if (second?.ordinal === ordinal) return second.value
		if (!rest) return undefined
		if (rest.length > 6) {
			if (!this.#byOrdinal) {
				const values = new Map<number, ScopeValue>()
				for (const cell of rest) values.set(cell.ordinal, cell.value)
				this.#byOrdinal = values
			}
			return this.#byOrdinal.get(ordinal)
		}
		for (const cell of rest) if (cell.ordinal === ordinal) return cell.value
		return undefined
	}

	getDeferred(scopeId: string, codec: ScopeCodec): ScopeValue | undefined {
		const deferred = this.#deferred
		if (!deferred) return undefined
		for (let index = 0; index < deferred.length; index++) {
			const cell = deferred[index]!
			if (deferredDefOf(cell).scopeId === scopeId) {
				return deferredCodecOf(cell) === codec ? cell.value : undefined
			}
		}
		return undefined
	}

	getByDefinition(def: ScopeDef<ScopeValue>, codec: ScopeCodec): ScopeValue | undefined {
		const deferred = this.#deferred
		if (deferred) {
			for (let index = 0; index < deferred.length; index++) {
				const cell = deferred[index]!
				if (deferredDefOf(cell) === def) {
					return cell.value
				}
			}
		}
		const scopeId = def.scopeId
		if (deferred) {
			for (let index = 0; index < deferred.length; index++) {
				const cell = deferred[index]!
				if (deferredDefOf(cell).scopeId === scopeId) {
					return deferredCodecOf(cell) === codec ? cell.value : undefined
				}
			}
		}
		for (let index = 0; index < this.size; index++) {
			const cell = this.at(index)
			const scope = scopeOf(cell)
			if (scope.scopeId === scopeId) {
				return scope.codec === codec ? cell.value : undefined
			}
		}
		return undefined
	}

	collectResources(): readonly Perm.ScopeResource[] {
		const deferred = this.#deferred
		if (this.size === 0 && !deferred) return emptyScopes
		const entries: [string, Perm.ScopeResource][] = []
		for (let index = 0; index < this.size; index++) {
			const cell = this.at(index)
			const scope = scopeOf(cell)
			const value = scope.codec.encodeText(cell.value)
			const resource: Perm.ScopeResource =
				scope.definition !== undefined
					? Object.freeze({ definition: scope.definition, key: scope.keyName, value })
					: Object.freeze({ key: scope.keyName, value })
			entries.push([scope.scopeId, resource])
		}
		if (deferred) {
			for (let index = 0; index < deferred.length; index++) {
				const cell = deferred[index]!
				const def = deferredDefOf(cell)
				const codec = deferredCodecOf(cell)
				const value = codec.encodeText(cell.value)
				const definition = def.definition
				const resource: Perm.ScopeResource =
					definition !== undefined
						? Object.freeze({ definition, key: def.key, value })
						: Object.freeze({ key: def.key, value })
				entries.push([def.scopeId, resource])
			}
		}
		entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		return Object.freeze(entries.map((entry) => entry[1]))
	}

	resolveDeferred(
		owner: object,
		resolveDef: (def: ScopeDef<ScopeValue>, codec: ScopeCodec) => ScopeRecord | null,
	): ContextValues {
		const deferred = this.#deferred
		if (!deferred) return this
		let first = this.#first
		let second = this.#second
		let rest: ScopeCell[] | undefined
		let added = false
		for (let index = 0; index < deferred.length; index++) {
			const cell = deferred[index]!
			const record = resolveDef(deferredDefOf(cell), deferredCodecOf(cell))
			if (!record) continue
			const resolvedCell = new ScopeCell(record, cell.value)
			added = true
			if (!first) first = resolvedCell
			else if (!second) second = resolvedCell
			else if (rest) rest.push(resolvedCell)
			else rest = this.#rest ? [...this.#rest, resolvedCell] : [resolvedCell]
		}
		if (!added) return this
		return new ScopeValues(owner, first, second, rest ?? this.#rest, false, undefined)
	}

	assertHost(owner: object): void {
		if (this.#owner !== undefined && this.#owner !== owner) {
			throw new TypeError('Permission context and scope must belong to the same Host')
		}
	}

	status(): 'ready' | 'pending' {
		if (!this.#pending) return 'ready'
		let pending = false
		for (let index = 0; index < this.size; index++) {
			const scope = scopeOf(this.at(index))
			requireLiveScope(scope)
			if (scope.reservations > 0) pending = true
		}
		this.#pending = pending
		return pending ? 'pending' : 'ready'
	}

	append(entries: ArrayLike<unknown> | undefined, key?: unknown, value?: unknown): ScopeValues {
		let pending = this.status() === 'pending'
		let owner = this.#owner
		let first = this.#first
		let second = this.#second
		let rest: ScopeCell[] | undefined
		let nextDeferred: DeferredScopeCell[] | undefined
		const count = entries?.length ?? 1
		let byId: Map<string, ScopeCell> | undefined
		if (count > 1 && count + this.size > 8) {
			byId = new Map()
			for (let index = 0; index < this.size; index++) {
				const cell = this.at(index)
				byId.set(scopeOf(cell).scopeId, cell)
			}
		}

		for (let index = 0; index < count; index++) {
			if (entries) {
				const entry = entries[index]
				if (!Array.isArray(entry) || entry.length !== 2) {
					throw new TypeError('A permission scope entry requires a key and a value')
				}
				key = entry[0]
				value = entry[1]
			}
			const ref = readScopeRef(key)
			if (ref.kind === 'record') {
				const { scope } = ref
				if (owner !== undefined && owner !== scope.owner) {
					throw new TypeError('Permission context and scope must belong to the same Host')
				}
				owner = scope.owner
				const normalized = scope.codec.normalize(value)
				const existing = byId
					? byId.get(scope.scopeId)
					: findCell(scope, first, second, rest ?? this.#rest, pending || scope.reservations > 0)
				if (existing) {
					if (existing.ordinal !== scope.ordinal || existing.value !== normalized) {
						throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
					}
					continue
				}
				const activeDeferred = nextDeferred ?? this.#deferred
				if (activeDeferred) {
					const existingIndex = findDeferredIndex(activeDeferred, scope.scopeId)
					if (existingIndex !== -1) {
						const prev = activeDeferred[existingIndex]!
						if (deferredCodecOf(prev) !== scope.codec || prev.value !== normalized) {
							throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
						}
						// Promote matching deferred cell into the registered ScopeCell.
						nextDeferred = nextDeferred ?? [...activeDeferred]
						nextDeferred.splice(existingIndex, 1)
					}
				}
				const cell = new ScopeCell(scope, normalized)
				pending ||= scope.reservations > 0
				byId?.set(scope.scopeId, cell)
				if (!first) first = cell
				else if (!second) second = cell
				else if (rest) rest.push(cell)
				else rest = this.#rest ? [...this.#rest, cell] : [cell]
			} else {
				const { def, codec } = ref
				const normalized = codec.normalize(value)
				const scopeId = def.scopeId
				const existingRegistered = byId
					? byId.get(scopeId)
					: findCellByScopeId(scopeId, first, second, rest ?? this.#rest)
				if (existingRegistered) {
					if (
						scopeOf(existingRegistered).codec !== codec ||
						existingRegistered.value !== normalized
					) {
						throw new TypeError(`Conflicting value for permission scope ${scopeId}`)
					}
					continue
				}
				const activeDeferred = nextDeferred ?? this.#deferred
				if (activeDeferred) {
					const existingIndex = findDeferredIndex(activeDeferred, scopeId)
					if (existingIndex !== -1) {
						const prev = activeDeferred[existingIndex]!
						if (deferredCodecOf(prev) !== codec || prev.value !== normalized) {
							throw new TypeError(`Conflicting value for permission scope ${scopeId}`)
						}
						continue
					}
				}
				const cell = new DeferredScopeCell(def, codec, normalized)
				if (nextDeferred) nextDeferred.push(cell)
				else nextDeferred = this.#deferred ? [...this.#deferred, cell] : [cell]
			}
		}
		if (
			first === this.#first &&
			second === this.#second &&
			rest === undefined &&
			nextDeferred === undefined
		) {
			return this
		}
		return new ScopeValues(
			owner,
			first,
			second,
			rest ?? this.#rest,
			pending,
			nextDeferred ?? this.#deferred,
		)
	}
}

function findCell(
	scope: ScopeRecord,
	first: ScopeCell | undefined,
	second: ScopeCell | undefined,
	rest: readonly ScopeCell[] | undefined,
	pending: boolean,
): ScopeCell | undefined {
	if (
		first &&
		(first.ordinal === scope.ordinal || (pending && scopeOf(first).scopeId === scope.scopeId))
	)
		return first
	if (
		second &&
		(second.ordinal === scope.ordinal || (pending && scopeOf(second).scopeId === scope.scopeId))
	)
		return second
	if (rest)
		for (const cell of rest) {
			if (cell.ordinal === scope.ordinal || (pending && scopeOf(cell).scopeId === scope.scopeId))
				return cell
		}
	return undefined
}

function findCellByScopeId(
	scopeId: string,
	first: ScopeCell | undefined,
	second: ScopeCell | undefined,
	rest: readonly ScopeCell[] | undefined,
): ScopeCell | undefined {
	if (first && scopeOf(first).scopeId === scopeId) return first
	if (second && scopeOf(second).scopeId === scopeId) return second
	if (rest) {
		for (const cell of rest) {
			if (scopeOf(cell).scopeId === scopeId) return cell
		}
	}
	return undefined
}

function findDeferredIndex(deferred: readonly DeferredScopeCell[], scopeId: string): number {
	for (let index = 0; index < deferred.length; index++) {
		if (deferredDefOf(deferred[index]!).scopeId === scopeId) return index
	}
	return -1
}

const emptyValues = /* @__PURE__ */ new ScopeValues(
	undefined,
	undefined,
	undefined,
	undefined,
	false,
	undefined,
)
let readContext: (context: unknown) => ScopeValues

class NativeContext implements Perm.Context {
	declare readonly [contextBrand]: true
	readonly #values: ScopeValues

	constructor(
		issuer: symbol,
		readonly subjectKey: string,
		values: ScopeValues,
		readonly signal: AbortSignal | undefined,
	) {
		if (issuer !== contextIssuer)
			throw new TypeError('Use createContext to create a permission context')
		this.#values = values
		Object.freeze(this)
	}

	static {
		Object.freeze(this.prototype)
		readContext = (context) => {
			if (!context || typeof context !== 'object' || !(#values in context)) {
				throw new TypeError('Expected a native permission context')
			}
			return context.#values
		}
	}

	with<Value extends ScopeValue>(key: Perm.ScopeRef<Value>, value: NoInfer<Value>): Perm.Context
	with(...entries: readonly Perm.ScopeEntry[]): Perm.Context
	with(first?: unknown, value?: unknown): Perm.Context {
		const values = this.#values
		let next: ScopeValues
		if (arguments.length === 0 || Array.isArray(first)) next = values.append(arguments)
		else if (arguments.length === 2) next = values.append(undefined, first, value)
		else throw new TypeError('A permission scope entry requires a key and a value')
		return next === values
			? this
			: new NativeContext(contextIssuer, this.subjectKey, next, this.signal)
	}

	get<Value extends ScopeValue>(key: Perm.ScopeRef<Value>): Value | undefined {
		const ref = readScopeRef(key)
		if (ref.kind === 'record') {
			const { scope } = ref
			this.#values.assertHost(scope.owner)
			this.#values.status()
			const found = this.#values.get(scope.ordinal)
			if (found !== undefined) return found as Value
			if (!this.#values.hasDeferred) return undefined
			return this.#values.getDeferred(scope.scopeId, scope.codec) as Value | undefined
		}
		this.#values.status()
		return this.#values.getByDefinition(ref.def, ref.codec) as Value | undefined
	}

	toScopes(): readonly Perm.ScopeResource[] {
		const values = this.#values
		values.status()
		return values.collectResources()
	}

	withSignal(signal: AbortSignal): Perm.Context {
		requireAbortSignal(signal)
		this.#values.status()
		if (signal === this.signal) return this
		const combined = this.signal ? AbortSignal.any([this.signal, signal]) : signal
		return new NativeContext(contextIssuer, this.subjectKey, this.#values, combined)
	}
}

/** Read the native cancellation state, including when a signal has its own properties. */
export function isSignalAborted(signal: AbortSignal): boolean {
	return getSignalAborted
		? getSignalAborted.call(signal)
		: Reflect.get(AbortSignal.prototype, 'aborted', signal)
}

/** Read the native cancellation reason, including when a signal has its own properties. */
export function signalReason(signal: AbortSignal): unknown {
	return getSignalReason
		? getSignalReason.call(signal)
		: Reflect.get(AbortSignal.prototype, 'reason', signal)
}

/** Throw the native cancellation reason when the signal is aborted. */
export function throwIfSignalAborted(signal: AbortSignal | undefined): void {
	if (signal && isSignalAborted(signal)) throw signalReason(signal)
}

function requireAbortSignal(signal: AbortSignal): void {
	if (!(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal')
	isSignalAborted(signal)
}

/** Build the identity of a call from authenticated or configured subject data. */
export function createContext(subjectKey: string, options?: ContextOptions): Perm.Context {
	requireText(subjectKey, 'subjectKey')
	if (options === undefined)
		return new NativeContext(contextIssuer, subjectKey, emptyValues, undefined)
	requireRecord(options, 'Permission context options')
	const keys = Reflect.ownKeys(options)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!
		if (key !== 'scopes' && key !== 'signal')
			throw new TypeError(`Unexpected permission context option: ${String(key)}`)
	}
	const { scopes, signal } = options
	if (signal !== undefined) requireAbortSignal(signal)
	if (scopes !== undefined && !Array.isArray(scopes)) throw new TypeError('scopes must be an array')
	const values = scopes === undefined ? emptyValues : emptyValues.append(scopes)
	return new NativeContext(contextIssuer, subjectKey, values, signal)
}

/** Build a native context directly from already validated committed scope cells. */
export function createCommittedContext(
	subjectKey: string,
	owner: object,
	first: ScopeCell | undefined,
	second: ScopeCell | undefined,
	rest: readonly ScopeCell[] | undefined,
	signal: AbortSignal | undefined,
): Perm.Context {
	requireText(subjectKey, 'subjectKey')
	if (signal !== undefined) requireAbortSignal(signal)
	const values =
		first === undefined
			? emptyValues
			: new ScopeValues(owner, first, second, rest, false, undefined)
	return new NativeContext(contextIssuer, subjectKey, values, signal)
}

/** Replace the signal on a native context when the caller already composed its original signal. */
export function replaceContextSignal(context: Perm.Context, signal: AbortSignal): Perm.Context {
	const values = readContext(context)
	values.status()
	if (signal === context.signal) return context
	return new NativeContext(contextIssuer, context.subjectKey, values, signal)
}

/** Validate native identity at a command boundary without deciding its eventual Host. */
export function assertPermissionContext(context: unknown): asserts context is Perm.Context {
	readContext(context).status()
}

export function contextValuesForHost(context: Perm.Context, owner: object): ScopeValues {
	const values = readContext(context)
	values.assertHost(owner)
	return values
}
