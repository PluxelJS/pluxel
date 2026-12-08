import { requireFields, requireText, type ScopeValue } from './codec.ts'
import { readScopeDefMeta, scopeIdentity, type ScopeDef } from './definition.ts'
import { encodeScopeResource, requireScopeEntry, type ScopeValueCell } from './scope-entry.ts'
import type { contextBrand, Perm } from './token.ts'

export interface ContextOptions {
	readonly scopes?: readonly Perm.ScopeEntry[]
	readonly signal?: AbortSignal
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
const emptyValues: readonly ScopeValueCell[] = /* @__PURE__ */ Object.freeze([])
const emptyResources: readonly Perm.ScopeResource[] = /* @__PURE__ */ Object.freeze([])
let readContext: (context: unknown) => readonly ScopeValueCell[]

function appendScopes(
	current: readonly ScopeValueCell[],
	additions: readonly ScopeValueCell[],
): readonly ScopeValueCell[] {
	let next: ScopeValueCell[] | undefined
	const byId =
		additions.length > 1 && current.length + additions.length > 8
			? new Map(current.map((cell) => [cell.scope.scopeId, cell]))
			: undefined
	for (const entry of additions) {
		const scopeId = entry.scope.scopeId
		const existing = byId
			? byId.get(scopeId)
			: (next ?? current).find((cell) => cell.scope.scopeId === scopeId)
		if (existing !== undefined) {
			if (existing.scope.codec.name !== entry.scope.codec.name || existing.value !== entry.value) {
				throw new TypeError(`Conflicting value for permission scope ${scopeId}`)
			}
			continue
		}
		next ??= current.slice()
		next.push(entry)
		byId?.set(scopeId, entry)
	}
	return next ?? current
}

class NativeContext implements Perm.Context {
	declare readonly [contextBrand]: true
	readonly #values: readonly ScopeValueCell[]

	constructor(
		issuer: symbol,
		readonly subjectKey: string,
		values: readonly ScopeValueCell[],
		readonly signal: AbortSignal | undefined,
	) {
		if (issuer !== contextIssuer) {
			throw new TypeError('Use createContext to create a permission context')
		}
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

	with<Value extends ScopeValue>(scope: ScopeDef<Value>, value: NoInfer<Value>): Perm.Context
	with(...entries: readonly Perm.ScopeEntry[]): Perm.Context
	with(...args: readonly unknown[]): Perm.Context {
		const [scope, value] = args
		const meta = readScopeDefMeta(scope)
		const additions =
			meta && args.length === 2
				? [
						{
							scope: scopeIdentity(scope as ScopeDef<any>, meta),
							value: meta.codec.normalize(value),
						},
					]
				: args.map(requireScopeEntry)
		const next = appendScopes(this.#values, additions)
		return next === this.#values
			? this
			: new NativeContext(contextIssuer, this.subjectKey, next, this.signal)
	}

	get<Value extends ScopeValue>(scope: ScopeDef<Value>): Value | undefined {
		const { scopeId, codec } = scopeIdentity(scope)
		const cell = this.#values.find((entry) => entry.scope.scopeId === scopeId)
		if (cell === undefined) return undefined
		if (cell.scope.codec.name !== codec.name)
			throw new TypeError(`Conflicting codec for permission scope: ${scopeId}`)
		return cell.value as Value
	}

	toScopes(): readonly Perm.ScopeResource[] {
		if (this.#values.length === 0) return emptyResources
		const entries = this.#values
			.map((cell) => [cell.scope.scopeId, encodeScopeResource(cell)] as const)
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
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
export function createContext(subjectKey: string, options?: ContextOptions): Perm.Context {
	if (options !== undefined)
		requireFields(options, ['scopes', 'signal'], 'permission context option')
	const { scopes, signal } = options ?? {}
	if (scopes !== undefined && !Array.isArray(scopes)) throw new TypeError('scopes must be an array')
	const additions: ScopeValueCell[] = []
	if (scopes !== undefined) {
		for (let index = 0; index < scopes.length; index++) {
			additions.push(requireScopeEntry(scopes[index]))
		}
	}
	const values = appendScopes(emptyValues, additions)
	return createContextFromScopes(subjectKey, values, signal)
}

/** Build a native context using dimension values already checked by the caller. */
export function createContextFromScopes(
	subjectKey: string,
	values: readonly ScopeValueCell[],
	signal: AbortSignal | undefined,
): Perm.Context {
	requireText(subjectKey, 'subjectKey')
	if (signal !== undefined) requireAbortSignal(signal)
	return new NativeContext(
		contextIssuer,
		subjectKey,
		values.length === 0 ? emptyValues : values,
		signal,
	)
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

export function readContextScopes(context: Perm.Context): readonly ScopeValueCell[] {
	return readContext(context)
}
