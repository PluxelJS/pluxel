import { requireRecord, requireText } from './codec.ts'
import { scopeDefinitions, scopeIdentity, type ScopeIdentity } from './definition.ts'
import {
	cellScope,
	cellValue,
	encodeScopeResource,
	requireScopeEntry,
	ScopeValueCell,
} from './scope-entry.ts'
import type { contextBrand, Perm, PermissionEngine } from './token.ts'

const contextIssuer = Symbol('Permission context issuer')
const getSignalAborted =
	typeof AbortSignal === 'function'
		? /* @__PURE__ */ Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get
		: undefined
const getSignalReason =
	typeof AbortSignal === 'function'
		? /* @__PURE__ */ Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'reason')?.get
		: undefined
const emptyResources: readonly Perm.ScopeResource[] = /* @__PURE__ */ Object.freeze([])
let readContext: (context: unknown) => ScopeValues

function findCell(
	scopeId: string,
	first: ScopeValueCell | undefined,
	second: ScopeValueCell | undefined,
	rest: readonly ScopeValueCell[] | undefined,
): ScopeValueCell | undefined {
	if (first !== undefined && cellScope(first).scopeId === scopeId) return first
	if (second !== undefined && cellScope(second).scopeId === scopeId) return second
	if (rest !== undefined) {
		for (let index = 0; index < rest.length; index++) {
			const cell = rest[index]!
			if (cellScope(cell).scopeId === scopeId) return cell
		}
	}
	return undefined
}

/** Most incoming events carry at most two dimensions. Holds a 1-slot per-catalog resolution cache. */
export class ScopeValues {
	readonly size: number
	readonly #first: ScopeValueCell | undefined
	readonly #second: ScopeValueCell | undefined
	readonly #rest: readonly ScopeValueCell[] | undefined
	#lastCatalog: object | undefined
	#lastResolved: PermissionEngine.ScopeContextValues | undefined
	#more: WeakMap<object, PermissionEngine.ScopeContextValues> | undefined

	constructor(
		first: ScopeValueCell | undefined,
		second: ScopeValueCell | undefined,
		rest: readonly ScopeValueCell[] | undefined,
		lastCatalog?: object,
		lastResolved?: PermissionEngine.ScopeContextValues,
	) {
		this.#first = first
		this.#second = second
		this.#rest = rest
		this.#lastCatalog = lastCatalog
		this.#lastResolved = lastResolved
		this.size = rest ? rest.length + 2 : second ? 2 : first ? 1 : 0
	}

	static {
		Object.freeze(this.prototype)
	}

	at(index: number): ScopeValueCell {
		if (index === 0) return this.#first!
		if (index === 1) return this.#second!
		return this.#rest![index - 2]!
	}

	find(scopeId: string): ScopeValueCell | undefined {
		return findCell(scopeId, this.#first, this.#second, this.#rest)
	}

	cached(catalog: object): PermissionEngine.ScopeContextValues | undefined {
		if (this.#lastCatalog === catalog) return this.#lastResolved
		const hit = this.#more?.get(catalog)
		if (hit !== undefined) {
			this.#lastCatalog = catalog
			this.#lastResolved = hit
		}
		return hit
	}

	cache(
		catalog: object,
		resolved: PermissionEngine.ScopeContextValues,
	): PermissionEngine.ScopeContextValues {
		if (this.#lastCatalog !== undefined && this.#lastCatalog !== catalog) {
			const more = (this.#more ??= new WeakMap())
			if (this.#lastResolved !== undefined) more.set(this.#lastCatalog, this.#lastResolved)
			more.set(catalog, resolved)
		} else if (this.#more !== undefined) {
			this.#more.set(catalog, resolved)
		}
		this.#lastCatalog = catalog
		this.#lastResolved = resolved
		return resolved
	}

	appendOne(scope: ScopeIdentity, value: Perm.ScopeValue): ScopeValues {
		const existing = findCell(scope.scopeId, this.#first, this.#second, this.#rest)
		if (existing !== undefined) {
			if (cellScope(existing).codec.name !== scope.codec.name || cellValue(existing) !== value) {
				throw new TypeError(`Conflicting value for permission scope ${scope.scopeId}`)
			}
			return this
		}
		const cell = new ScopeValueCell(scope, value)
		if (this.#first === undefined) return new ScopeValues(cell, undefined, undefined)
		if (this.#second === undefined) return new ScopeValues(this.#first, cell, undefined)
		const rest = this.#rest ? [...this.#rest, cell] : [cell]
		return new ScopeValues(this.#first, this.#second, rest)
	}

	appendEntries(entries: ArrayLike<unknown>): ScopeValues {
		const count = entries.length
		if (count === 0) return this
		let first = this.#first
		let second = this.#second
		let rest: ScopeValueCell[] | undefined
		let changed = false
		let byId: Map<string, ScopeValueCell> | undefined
		if (count > 1 && this.size + count > 8) {
			byId = new Map()
			for (let index = 0; index < this.size; index++) {
				const cell = this.at(index)
				byId.set(cellScope(cell).scopeId, cell)
			}
		}
		for (let index = 0; index < count; index++) {
			const cell = requireScopeEntry(entries[index])
			const scope = cellScope(cell)
			const scopeId = scope.scopeId
			const existing = byId
				? byId.get(scopeId)
				: findCell(scopeId, first, second, rest ?? this.#rest)
			if (existing !== undefined) {
				if (
					cellScope(existing).codec.name !== scope.codec.name ||
					cellValue(existing) !== cellValue(cell)
				) {
					throw new TypeError(`Conflicting value for permission scope ${scopeId}`)
				}
				continue
			}
			changed = true
			if (first === undefined) first = cell
			else if (second === undefined) second = cell
			else {
				rest ??= this.#rest ? this.#rest.slice() : []
				rest.push(cell)
			}
			byId?.set(scopeId, cell)
		}
		return changed ? new ScopeValues(first, second, rest ?? this.#rest) : this
	}
}

export const emptyScopeValues: ScopeValues = /* @__PURE__ */ new ScopeValues(
	undefined,
	undefined,
	undefined,
)

class NativeContext implements Perm.Context {
	declare readonly [contextBrand]: true
	readonly #values: ScopeValues
	readonly subjectKey: string
	readonly signal: AbortSignal | undefined

	constructor(
		issuer: symbol,
		subjectKey: string,
		values: ScopeValues,
		signal: AbortSignal | undefined,
	) {
		if (issuer !== contextIssuer) {
			throw new TypeError('Use createPermContext to create a permission context')
		}
		this.subjectKey = subjectKey
		this.signal = signal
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

	with<Value extends Perm.ScopeValue>(scope: Perm.Scope<Value>, value: NoInfer<Value>): Perm.Context
	with(...entries: readonly Perm.ScopeEntry[]): Perm.Context
	with(first?: unknown, value?: unknown): Perm.Context {
		const count = arguments.length
		if (count === 0) return this
		const values = this.#values
		let next: ScopeValues
		if (count === 2) {
			const scope = scopeDefinitions.get(first as object)
			next = scope
				? values.appendOne(scope, scope.codec.normalize(value))
				: values.appendEntries(arguments)
		} else {
			next = values.appendEntries(arguments)
		}
		return next === values
			? this
			: new NativeContext(contextIssuer, this.subjectKey, next, this.signal)
	}

	get<Value extends Perm.ScopeValue>(scope: Perm.Scope<Value>): Value | undefined {
		const { scopeId, codec } = scopeIdentity(scope)
		const cell = this.#values.find(scopeId)
		if (cell === undefined) return undefined
		if (cellScope(cell).codec.name !== codec.name)
			throw new TypeError(`Conflicting codec for permission scope: ${scopeId}`)
		return cellValue(cell) as Value
	}

	toScopes(): readonly Perm.ScopeResource[] {
		const values = this.#values
		const size = values.size
		if (size === 0) return emptyResources
		if (size === 1) return Object.freeze([encodeScopeResource(values.at(0))])
		if (size === 2) {
			const first = values.at(0)
			const second = values.at(1)
			const firstResource = encodeScopeResource(first)
			const secondResource = encodeScopeResource(second)
			return Object.freeze(
				cellScope(first).scopeId <= cellScope(second).scopeId
					? [firstResource, secondResource]
					: [secondResource, firstResource],
			)
		}
		const entries: [string, Perm.ScopeResource][] = []
		for (let index = 0; index < size; index++) {
			const cell = values.at(index)
			entries.push([cellScope(cell).scopeId, encodeScopeResource(cell)])
		}
		entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		return Object.freeze(entries.map(([, resource]) => resource))
	}

	withSignal(signal: AbortSignal): Perm.Context {
		requireAbortSignal(signal)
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
export function createPermContext(subjectKey: string, options?: Perm.ContextOptions): Perm.Context {
	requireText(subjectKey, 'subjectKey')
	if (options === undefined) {
		return new NativeContext(contextIssuer, subjectKey, emptyScopeValues, undefined)
	}
	requireRecord(options, 'permission context option')
	const keys = Reflect.ownKeys(options)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!
		if (key !== 'scopes' && key !== 'signal') {
			throw new TypeError(`Unexpected permission context option field: ${String(key)}`)
		}
	}
	const { scopes, signal } = options
	if (signal !== undefined) requireAbortSignal(signal)
	if (scopes !== undefined && !Array.isArray(scopes)) throw new TypeError('scopes must be an array')
	const values =
		scopes === undefined || scopes.length === 0
			? emptyScopeValues
			: emptyScopeValues.appendEntries(scopes)
	return new NativeContext(contextIssuer, subjectKey, values, signal)
}

/** Build a native context using dimension values already checked by the caller. */
export function createContextFromScopeValues(
	subjectKey: string,
	values: ScopeValues,
	signal: AbortSignal | undefined,
): Perm.Context {
	requireText(subjectKey, 'subjectKey')
	if (signal !== undefined) requireAbortSignal(signal)
	return new NativeContext(contextIssuer, subjectKey, values, signal)
}

/** Replace the signal on a native context when the caller already composed its original signal. */
export function replaceContextSignal(context: Perm.Context, signal: AbortSignal): Perm.Context {
	const values = readContext(context)
	if (signal === context.signal) return context
	return new NativeContext(contextIssuer, context.subjectKey, values, signal)
}

/** Validate native identity before it is passed to a Host. */
export function assertPermissionContext(context: unknown): asserts context is Perm.Context {
	readContext(context)
}

export function readContextScopes(context: Perm.Context): ScopeValues {
	return readContext(context)
}
