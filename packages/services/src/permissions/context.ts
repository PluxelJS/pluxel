import { requireRecord, requireText, type ScopeCodec, type ScopeValue } from './codec.ts'
import { readScopeDefMeta, type ScopeDef, type ScopeDefMeta } from './definition.ts'
import { requireLiveScope, tryReadScopeKey, type ScopeRecord } from './scope-key.ts'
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

export interface DeferredScopeResolver {
	resolveDef(def: ScopeDef<ScopeValue>, meta: ScopeDefMeta): ScopeRecord | null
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

class DeferredScopeCell {
	constructor(
		readonly def: ScopeDef<ScopeValue>,
		readonly meta: ScopeDefMeta,
		readonly value: ScopeValue,
	) {}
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
	readonly #deferredFirst: DeferredScopeCell | undefined
	readonly #deferredSecond: DeferredScopeCell | undefined
	readonly #deferredRest: readonly DeferredScopeCell[] | undefined
	#pending: boolean
	#byOrdinal: ReadonlyMap<number, ScopeValue> | undefined
	#resolvedCatalog: object | undefined
	#resolvedForCatalog: ContextValues | undefined

	constructor(
		owner: object | undefined,
		first: ScopeCell | undefined,
		second: ScopeCell | undefined,
		rest: readonly ScopeCell[] | undefined,
		pending: boolean,
		deferredFirst?: DeferredScopeCell | undefined,
		deferredSecond?: DeferredScopeCell | undefined,
		deferredRest?: readonly DeferredScopeCell[] | undefined,
	) {
		this.#owner = owner
		this.#first = first
		this.#second = second
		this.#rest = rest
		this.#deferredFirst = deferredFirst
		this.#deferredSecond = deferredSecond
		this.#deferredRest = deferredRest && deferredRest.length > 0 ? deferredRest : undefined
		this.#pending = pending
		this.size = rest ? rest.length + 2 : second ? 2 : first ? 1 : 0
		this.hasDeferred = deferredFirst !== undefined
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
		const found = findDeferredCell(
			scopeId,
			this.#deferredFirst,
			this.#deferredSecond,
			this.#deferredRest,
		)
		return found && found.meta.codec === codec ? found.value : undefined
	}

	getByDefinition(def: ScopeDef<ScopeValue>, meta: ScopeDefMeta): ScopeValue | undefined {
		const d1 = this.#deferredFirst
		if (d1 !== undefined) {
			if (d1.def === def) return d1.value
			const d2 = this.#deferredSecond
			if (d2 !== undefined) {
				if (d2.def === def) return d2.value
				const dRest = this.#deferredRest
				if (dRest !== undefined) {
					for (let index = 0; index < dRest.length; index++) {
						const cell = dRest[index]!
						if (cell.def === def) return cell.value
					}
				}
			}
		}
		const scopeId = meta.scopeId()
		if (d1 !== undefined) {
			const found = findDeferredCell(scopeId, d1, this.#deferredSecond, this.#deferredRest)
			if (found !== undefined) return found.meta.codec === meta.codec ? found.value : undefined
		}
		for (let index = 0; index < this.size; index++) {
			const cell = this.at(index)
			const scope = scopeOf(cell)
			if (scope.scopeId === scopeId) {
				return scope.codec === meta.codec ? cell.value : undefined
			}
		}
		return undefined
	}

	collectResources(): readonly Perm.ScopeResource[] {
		const d1 = this.#deferredFirst
		if (this.size === 0 && d1 === undefined) return emptyScopes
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
		if (d1 !== undefined) {
			pushDeferredResource(entries, d1)
			const d2 = this.#deferredSecond
			if (d2 !== undefined) {
				pushDeferredResource(entries, d2)
				const dRest = this.#deferredRest
				if (dRest !== undefined) {
					for (let index = 0; index < dRest.length; index++) {
						pushDeferredResource(entries, dRest[index]!)
					}
				}
			}
		}
		entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		return Object.freeze(entries.map((entry) => entry[1]))
	}

	resolveForCatalog(catalog: DeferredScopeResolver, owner: object): ContextValues {
		if (this.#resolvedCatalog === catalog) return this.#resolvedForCatalog!
		const d1 = this.#deferredFirst
		if (d1 === undefined) return this
		let first = this.#first
		let second = this.#second
		let rest: ScopeCell[] | undefined
		let added = false
		const r1 = catalog.resolveDef(d1.def, d1.meta)
		if (r1 !== null) {
			const cell = new ScopeCell(r1, d1.value)
			added = true
			if (!first) first = cell
			else if (!second) second = cell
			else rest = this.#rest ? [...this.#rest, cell] : [cell]
		}
		const d2 = this.#deferredSecond
		if (d2 !== undefined) {
			const r2 = catalog.resolveDef(d2.def, d2.meta)
			if (r2 !== null) {
				const cell = new ScopeCell(r2, d2.value)
				added = true
				if (!first) first = cell
				else if (!second) second = cell
				else if (rest) rest.push(cell)
				else rest = this.#rest ? [...this.#rest, cell] : [cell]
			}
			const dRest = this.#deferredRest
			if (dRest !== undefined) {
				for (let index = 0; index < dRest.length; index++) {
					const deferredCell = dRest[index]!
					const record = catalog.resolveDef(deferredCell.def, deferredCell.meta)
					if (record === null) continue
					const cell = new ScopeCell(record, deferredCell.value)
					added = true
					if (!first) first = cell
					else if (!second) second = cell
					else if (rest) rest.push(cell)
					else rest = this.#rest ? [...this.#rest, cell] : [cell]
				}
			}
		}
		const resolved = added ? new ScopeValues(owner, first, second, rest ?? this.#rest, false) : this
		this.#resolvedCatalog = catalog
		this.#resolvedForCatalog = resolved
		return resolved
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
		let dFirst = this.#deferredFirst
		let dSecond = this.#deferredSecond
		let dRest: DeferredScopeCell[] | undefined
		let dChanged = false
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
			const scope = tryReadScopeKey(key)
			if (scope !== undefined) {
				requireLiveScope(scope)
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
				if (dFirst !== undefined) {
					const activeDRest = dRest !== undefined ? dRest : this.#deferredRest
					if (dFirst.meta.scopeId() === scope.scopeId) {
						if (dFirst.meta.codec !== scope.codec || dFirst.value !== normalized) {
							throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
						}
						dFirst = dSecond
						if (activeDRest && activeDRest.length > 0) {
							dSecond = activeDRest[0]
							dRest = activeDRest.length > 1 ? activeDRest.slice(1) : []
						} else {
							dSecond = undefined
							if (dRest !== undefined) dRest = []
						}
						dChanged = true
					} else if (dSecond !== undefined && dSecond.meta.scopeId() === scope.scopeId) {
						if (dSecond.meta.codec !== scope.codec || dSecond.value !== normalized) {
							throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
						}
						if (activeDRest && activeDRest.length > 0) {
							dSecond = activeDRest[0]
							dRest = activeDRest.length > 1 ? activeDRest.slice(1) : []
						} else {
							dSecond = undefined
							if (dRest !== undefined) dRest = []
						}
						dChanged = true
					} else if (activeDRest !== undefined) {
						const matchIndex = findDeferredRestIndex(activeDRest, scope.scopeId)
						if (matchIndex !== -1) {
							const prev = activeDRest[matchIndex]!
							if (prev.meta.codec !== scope.codec || prev.value !== normalized) {
								throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
							}
							dRest = dRest ?? [...activeDRest]
							dRest.splice(matchIndex, 1)
							dChanged = true
						}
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
				const meta = readScopeDefMeta(key)
				if (!meta) throw new TypeError('Expected a permission scope key or declaration')
				const def = key as ScopeDef<ScopeValue>
				const codec = meta.codec
				const normalized = codec.normalize(value)
				const scopeId = meta.scopeId()
				if (first !== undefined) {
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
				}
				if (dFirst !== undefined) {
					const existingDeferred = findDeferredCell(
						scopeId,
						dFirst,
						dSecond,
						dRest !== undefined ? dRest : this.#deferredRest,
					)
					if (existingDeferred !== undefined) {
						if (existingDeferred.meta.codec !== codec || existingDeferred.value !== normalized) {
							throw new TypeError(`Conflicting value for permission scope ${scopeId}`)
						}
						continue
					}
				}
				const cell = new DeferredScopeCell(def, meta, normalized)
				dChanged = true
				if (!dFirst) dFirst = cell
				else if (!dSecond) dSecond = cell
				else if (dRest) dRest.push(cell)
				else dRest = this.#deferredRest ? [...this.#deferredRest, cell] : [cell]
			}
		}
		if (first === this.#first && second === this.#second && rest === undefined && !dChanged) {
			return this
		}
		return new ScopeValues(
			owner,
			first,
			second,
			rest ?? this.#rest,
			pending,
			dFirst,
			dSecond,
			dRest !== undefined ? dRest : this.#deferredRest,
		)
	}
}

function pushDeferredResource(
	entries: [string, Perm.ScopeResource][],
	cell: DeferredScopeCell,
): void {
	const { def, meta } = cell
	const value = meta.codec.encodeText(cell.value)
	const definition = def.definition
	const resource: Perm.ScopeResource =
		definition !== undefined
			? Object.freeze({ definition, key: def.key, value })
			: Object.freeze({ key: def.key, value })
	entries.push([meta.scopeId(), resource])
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

function findDeferredCell(
	scopeId: string,
	first: DeferredScopeCell | undefined,
	second: DeferredScopeCell | undefined,
	rest: readonly DeferredScopeCell[] | undefined,
): DeferredScopeCell | undefined {
	if (first === undefined) return undefined
	if (first.meta.scopeId() === scopeId) return first
	if (second === undefined) return undefined
	if (second.meta.scopeId() === scopeId) return second
	if (rest !== undefined) {
		for (let index = 0; index < rest.length; index++) {
			const cell = rest[index]!
			if (cell.meta.scopeId() === scopeId) return cell
		}
	}
	return undefined
}

function findDeferredRestIndex(rest: readonly DeferredScopeCell[], scopeId: string): number {
	for (let index = 0; index < rest.length; index++) {
		if (rest[index]!.meta.scopeId() === scopeId) return index
	}
	return -1
}

const emptyValues = /* @__PURE__ */ new ScopeValues(
	undefined,
	undefined,
	undefined,
	undefined,
	false,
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
		const scope = tryReadScopeKey(key)
		if (scope !== undefined) {
			requireLiveScope(scope)
			this.#values.assertHost(scope.owner)
			this.#values.status()
			const found = this.#values.get(scope.ordinal)
			if (found !== undefined) return found as Value
			if (!this.#values.hasDeferred) return undefined
			return this.#values.getDeferred(scope.scopeId, scope.codec) as Value | undefined
		}
		const meta = readScopeDefMeta(key)
		if (!meta) throw new TypeError('Expected a permission scope key or declaration')
		this.#values.status()
		return this.#values.getByDefinition(key as unknown as ScopeDef<ScopeValue>, meta) as
			| Value
			| undefined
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

/** Validate native identity before it is passed to a Host. */
export function assertPermissionContext(context: unknown): asserts context is Perm.Context {
	readContext(context).status()
}

export function contextValuesForHost(context: Perm.Context, owner: object): ScopeValues {
	const values = readContext(context)
	values.assertHost(owner)
	return values
}
