import type { ScopeIdentity } from './definition.ts'
import type { Perm } from './token.ts'

export interface ScopeTerm {
	readonly scope: ScopeIdentity
	readonly values: readonly Perm.ScopeValue[]
}

export const MAX_SCOPE_VALUES = 128

let readTerms: (selector: unknown) => readonly ScopeTerm[] | undefined

class NativeScopeSelector {
	readonly #terms: readonly ScopeTerm[]

	constructor(terms: readonly ScopeTerm[]) {
		this.#terms = terms
		Object.freeze(this)
	}

	static {
		Object.freeze(this.prototype)
		readTerms = (selector) =>
			selector && typeof selector === 'object' && #terms in selector
				? (selector as NativeScopeSelector).#terms
				: undefined
	}
}

export function createSelector(terms: readonly ScopeTerm[]): Perm.ScopeSelector {
	return new NativeScopeSelector(terms) as unknown as Perm.ScopeSelector
}

export function readSelector(selector: Perm.ScopeSelector): readonly ScopeTerm[] {
	const terms = readTerms(selector)
	if (!terms) throw new TypeError('Expected a native permission scope selector')
	return terms
}

/** All terms must match. Each canonical scope may appear once. */
export function allOfScopes(...selectors: readonly Perm.ScopeSelector[]): Perm.ScopeSelector {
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
