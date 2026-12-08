import type { ScopeValue } from './codec.ts'
import type { ScopeIdentity } from './definition.ts'
import type { Perm } from './token.ts'

export interface ScopeTerm {
	readonly scope: ScopeIdentity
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

/** All terms must match. Each canonical scope may appear once. */
export function allOf(...selectors: readonly Perm.ScopeSelector[]): Perm.ScopeSelector {
	const terms: ScopeTerm[] = []
	const scopeIds = new Set<string>()
	for (const selector of selectors) {
		for (const term of readSelector(selector)) {
			const { scopeId } = term.scope
			if (scopeIds.has(scopeId)) throw new TypeError(`Duplicate scope key: ${scopeId}`)
			scopeIds.add(scopeId)
			terms.push(term)
		}
	}
	return createSelector(terms)
}
