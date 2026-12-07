import type { PluginDefinitionAddress } from '@pluxel/core'
import type { ScopeCodec, ScopeCodecName, ScopeType, ScopeValue } from './codec.ts'
import { readScopeDefMeta, type ActionDescription, type ScopeDef } from './definition.ts'
import { createSelector, MAX_SCOPE_VALUES, readSelector, type ScopeTerm } from './selector.ts'
import type { Perm } from './token.ts'

export { createSelector, MAX_SCOPE_VALUES, readSelector, type ScopeTerm } from './selector.ts'

export interface ScopeRegistration {
	readonly scopeId: string
	readonly definition: PluginDefinitionAddress | undefined
	readonly keyName: string
	readonly type: ScopeType
	readonly codecName: ScopeCodecName
	readonly key: {
		readonly key: string
		readonly definition: PluginDefinitionAddress | undefined
		readonly scopeId: string
	}
	readonly label?: ActionDescription
	readonly description?: ActionDescription
}

export interface ScopeRecord extends ScopeRegistration {
	readonly ordinal: number
	readonly owner: object
	readonly codec: ScopeCodec
	/** Positive while staged, -1 for a committed key, zero after final release. */
	reservations: number
}

export type ResolvedScopeRef =
	| { readonly kind: 'record'; readonly scope: ScopeRecord }
	| { readonly kind: 'definition'; readonly def: ScopeDef<ScopeValue>; readonly codec: ScopeCodec }

const keys = /* @__PURE__ */ new WeakMap<object, ScopeRecord>()

export function requireLiveScope(scope: ScopeRecord): void {
	if (scope.reservations === 0) throw new TypeError(`Revoked permission scope: ${scope.scopeId}`)
}

export function tryReadScopeKey(key: unknown): ScopeRecord | undefined {
	if (!key || typeof key !== 'object') return undefined
	return keys.get(key)
}

export function readScopeKey(key: unknown): ScopeRecord {
	const scope = tryReadScopeKey(key)
	if (!scope) throw new TypeError('Expected a registered permission scope key')
	requireLiveScope(scope)
	return scope
}

export function readScopeRef(ref: unknown): ResolvedScopeRef {
	const scope = tryReadScopeKey(ref)
	if (scope) {
		requireLiveScope(scope)
		return { kind: 'record', scope }
	}
	const meta = readScopeDefMeta(ref)
	if (meta) {
		return { kind: 'definition', def: ref as ScopeDef<ScopeValue>, codec: meta.codec }
	}
	throw new TypeError('Expected a permission scope key or declaration')
}

export function createScopeRecord(
	owner: object,
	ordinal: number,
	scopeId: string,
	definition: PluginDefinitionAddress | undefined,
	keyName: string,
	type: ScopeType,
	codec: ScopeCodec,
	label?: ActionDescription,
	description?: ActionDescription,
): ScopeRecord {
	const token = Object.freeze({
		key: keyName,
		definition,
		scopeId,
		eq(value: ScopeValue) {
			requireLiveScope(scope)
			return createSelector([{ kind: 'record', scope, values: [codec.normalize(value)] }])
		},
		oneOf(values: readonly ScopeValue[]) {
			requireLiveScope(scope)
			if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SCOPE_VALUES) {
				throw new TypeError(`oneOf requires 1 to ${MAX_SCOPE_VALUES} values`)
			}
			const normalized = new Set<ScopeValue>()
			const count = values.length
			for (let index = 0; index < count; index++) normalized.add(codec.normalize(values[index]))
			return createSelector([{ kind: 'record', scope, values: [...normalized] }])
		},
		of(value: ScopeValue): Perm.ScopeEntry {
			requireLiveScope(scope)
			return Object.freeze([token, codec.normalize(value)] as unknown as Perm.ScopeEntry)
		},
	})
	const scope: ScopeRecord = {
		ordinal,
		owner,
		scopeId,
		definition,
		keyName,
		type,
		codec,
		codecName: codec.name,
		key: token,
		reservations: 1,
		...(label !== undefined ? { label } : {}),
		...(description !== undefined ? { description } : {}),
	}
	keys.set(token, scope)
	return scope
}

/** All terms must match. Each canonical scope can appear once and registered keys must belong to the same Host. */
export function allOf(...selectors: readonly Perm.ScopeSelector[]): Perm.ScopeSelector {
	const terms: ScopeTerm[] = []
	const scopeIds = new Set<string>()
	let owner: object | undefined
	for (const selector of selectors) {
		for (const term of readSelector(selector)) {
			let scopeId: string
			if (term.kind === 'record') {
				const { scope } = term
				requireLiveScope(scope)
				if (owner !== undefined && owner !== scope.owner) {
					throw new TypeError('Permission scope selector contains keys from different Hosts')
				}
				owner = scope.owner
				scopeId = scope.scopeId
			} else {
				scopeId = term.definition.scopeId
			}
			if (scopeIds.has(scopeId)) throw new TypeError(`Duplicate scope key: ${scopeId}`)
			scopeIds.add(scopeId)
			terms.push(term)
		}
	}
	return createSelector(terms)
}
