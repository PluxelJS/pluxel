import type { ScopeCodec, ScopeValue } from './codec.ts'
import type { ScopeDef } from './definition.ts'
import type { ScopeRecord } from './scope-key.ts'
import type { Perm } from './token.ts'

export type ScopeTerm =
	| {
			readonly kind: 'record'
			readonly scope: ScopeRecord
			readonly values: readonly ScopeValue[]
	  }
	| {
			readonly kind: 'definition'
			readonly definition: ScopeDef<ScopeValue>
			readonly codec: ScopeCodec
			readonly values: readonly ScopeValue[]
	  }

export const MAX_SCOPE_VALUES = 128

const selectorTerms = /* @__PURE__ */ new WeakMap<Perm.ScopeSelector, readonly ScopeTerm[]>()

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
