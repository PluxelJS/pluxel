import { requireRecord, requireText, type ScopeValue } from './codec.ts'
import { readScopeKey, requireLiveScope, type ScopeRecord } from './scope-key.ts'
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

export function createScopeCell(scope: ScopeRecord, value: ScopeValue): ScopeCell {
	return new ScopeCell(scope, value)
}

/** Most incoming events carry at most two dimensions. */
class ScopeValues implements ContextValues {
	readonly size: number
	readonly #owner: object | undefined
	readonly #first: ScopeCell | undefined
	readonly #second: ScopeCell | undefined
	readonly #rest: readonly ScopeCell[] | undefined
	#pending: boolean
	#byOrdinal: ReadonlyMap<number, ScopeValue> | undefined

	constructor(
		owner: object | undefined,
		first: ScopeCell | undefined,
		second: ScopeCell | undefined,
		rest: readonly ScopeCell[] | undefined,
		pending: boolean,
	) {
		this.#owner = owner
		this.#first = first
		this.#second = second
		this.#rest = rest
		this.#pending = pending
		this.size = rest ? rest.length + 2 : second ? 2 : first ? 1 : 0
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
		const count = entries?.length ?? 1
		let byName: Map<string, ScopeCell> | undefined
		if (count > 1 && count + this.size > 8) {
			byName = new Map()
			for (let index = 0; index < this.size; index++) {
				const cell = this.at(index)
				byName.set(scopeOf(cell).name, cell)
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
			const scope = readScopeKey(key)
			if (owner !== undefined && owner !== scope.owner) {
				throw new TypeError('Permission context and scope must belong to the same Host')
			}
			owner = scope.owner
			const normalized = scope.codec.normalize(value)
			const existing = byName
				? byName.get(scope.name)
				: findCell(scope, first, second, rest ?? this.#rest, pending || scope.reservations > 0)
			if (existing) {
				if (existing.ordinal !== scope.ordinal || existing.value !== normalized) {
					throw new TypeError(`Conflicting value for permission scope ${scope.name}`)
				}
				continue
			}
			const cell = new ScopeCell(scope, normalized)
			pending ||= scope.reservations > 0
			byName?.set(scope.name, cell)
			if (!first) first = cell
			else if (!second) second = cell
			else if (rest) rest.push(cell)
			else rest = this.#rest ? [...this.#rest, cell] : [cell]
		}
		if (first === this.#first && second === this.#second && rest === undefined) return this
		return new ScopeValues(owner, first, second, rest ?? this.#rest, pending)
	}
}

function findCell(
	scope: ScopeRecord,
	first: ScopeCell | undefined,
	second: ScopeCell | undefined,
	rest: readonly ScopeCell[] | undefined,
	pending: boolean,
): ScopeCell | undefined {
	if (first && (first.ordinal === scope.ordinal || (pending && scopeOf(first).name === scope.name)))
		return first
	if (
		second &&
		(second.ordinal === scope.ordinal || (pending && scopeOf(second).name === scope.name))
	)
		return second
	if (rest)
		for (const cell of rest) {
			if (cell.ordinal === scope.ordinal || (pending && scopeOf(cell).name === scope.name))
				return cell
		}
	return undefined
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

	with<Value extends ScopeValue>(key: Perm.ScopeKey<Value>, value: NoInfer<Value>): Perm.Context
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

	get<Value extends ScopeValue>(key: Perm.ScopeKey<Value>): Value | undefined {
		const scope = readScopeKey(key)
		this.#values.assertHost(scope.owner)
		this.#values.status()
		return this.#values.get(scope.ordinal) as Value | undefined
	}

	toScopes(): readonly Perm.ScopeResource[] {
		const values = this.#values
		values.status()
		if (values.size === 0) return emptyScopes
		const resources: Perm.ScopeResource[] = []
		for (let index = 0; index < values.size; index++) {
			const cell = values.at(index)
			const { name, codec } = scopeOf(cell)
			resources.push(Object.freeze({ key: name, value: codec.encodeText(cell.value) }))
		}
		return Object.freeze(resources.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)))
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
		first === undefined ? emptyValues : new ScopeValues(owner, first, second, rest, false)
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
