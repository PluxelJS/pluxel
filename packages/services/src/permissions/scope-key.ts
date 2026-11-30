import type { ScopeCodec, ScopeCodecName, ScopeType, ScopeValue } from './codec.ts'
import type { Perm } from './token.ts'

export interface ScopeRegistration {
	readonly name: string
	readonly type: ScopeType
	readonly codecName: ScopeCodecName
	readonly key: { readonly key: string }
}

export interface ScopeRecord extends ScopeRegistration {
	readonly ordinal: number
	readonly owner: object
	readonly codec: ScopeCodec
	/** Positive while staged, -1 for a committed key, zero after final release. */
	reservations: number
}

export interface ScopeTerm {
	readonly scope: ScopeRecord
	readonly values: readonly ScopeValue[]
}

export const MAX_SCOPE_VALUES = 128
const keys = /* @__PURE__ */ new WeakMap<object, ScopeRecord>()
const selectorTerms = /* @__PURE__ */ new WeakMap<Perm.ScopeSelector, readonly ScopeTerm[]>()

export function requireLiveScope(scope: ScopeRecord): void {
	if (scope.reservations === 0) throw new TypeError(`Revoked permission scope: ${scope.name}`)
}

export function readScopeKey(key: unknown): ScopeRecord {
	const scope = keys.get(key as object)
	if (!scope) throw new TypeError('Expected a registered permission scope key')
	requireLiveScope(scope)
	return scope
}

export function createScopeRecord(
	owner: object,
	ordinal: number,
	name: string,
	type: ScopeType,
	codec: ScopeCodec,
): ScopeRecord {
	const token = Object.freeze({
		key: name,
		eq(value: ScopeValue) {
			requireLiveScope(scope)
			return createSelector([{ scope, values: [codec.normalize(value)] }])
		},
		oneOf(values: readonly ScopeValue[]) {
			requireLiveScope(scope)
			if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SCOPE_VALUES) {
				throw new TypeError(`oneOf requires 1 to ${MAX_SCOPE_VALUES} values`)
			}
			const normalized = new Set<ScopeValue>()
			const count = values.length
			for (let index = 0; index < count; index++) normalized.add(codec.normalize(values[index]))
			return createSelector([{ scope, values: [...normalized] }])
		},
	})
	const scope: ScopeRecord = {
		ordinal,
		owner,
		name,
		type,
		codec,
		codecName: codec.name,
		key: token,
		reservations: 1,
	}
	keys.set(token, scope)
	return scope
}

export function createSelector(terms: readonly ScopeTerm[]): Perm.ScopeSelector {
	const token = Object.freeze({}) as Perm.ScopeSelector
	selectorTerms.set(token, terms)
	return token
}

export function readSelector(selector: Perm.ScopeSelector): readonly ScopeTerm[] {
	const terms = selectorTerms.get(selector)
	if (!terms) throw new TypeError('Expected a native permission scope selector')
	return terms
}

/** All terms must match. Each scope can appear once and must belong to the same Host. */
export function allOf(...selectors: readonly Perm.ScopeSelector[]): Perm.ScopeSelector {
	const terms: ScopeTerm[] = []
	const names = new Set<string>()
	let owner: object | undefined
	for (const selector of selectors) {
		for (const term of readSelector(selector)) {
			const { scope } = term
			requireLiveScope(scope)
			if (owner !== undefined && owner !== scope.owner) {
				throw new TypeError('Permission scope selector contains keys from different Hosts')
			}
			if (names.has(scope.name)) throw new TypeError(`Duplicate scope key: ${scope.name}`)
			owner = scope.owner
			names.add(scope.name)
			terms.push(term)
		}
	}
	return createSelector(terms)
}
