import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	parsePluginDefinitionReference,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import type { ScopeCodec } from './codec.ts'
import type { Perm } from './token.ts'

const namePattern = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/

export function isPermissionName(value: unknown): value is string {
	return typeof value === 'string' && namePattern.test(value)
}

/** Validate one exact action name. No wildcard or implicit normalization. */
export function parsePermissionActionName(value: unknown): string {
	if (!isPermissionName(value)) throw new TypeError('Invalid permission action')
	return value
}

/** Accept an exact action, the global wildcard or a terminal subtree wildcard. */
export function parsePermissionActionPattern(value: unknown): string {
	if (value === '*') return value
	if (
		typeof value !== 'string' ||
		!isPermissionName(value.endsWith('.*') ? value.slice(0, -2) : value)
	) {
		throw new TypeError('Invalid permission action pattern')
	}
	return value
}

/** Format a canonical permission scope identifier from an optional plugin owner and scope key. */
export function formatPermissionScopeId(
	definition: PluginDefinitionAddress | undefined,
	key: string,
): string {
	if (!isPermissionName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	if (definition === undefined) return key
	const canonical = parsePluginDefinitionAddress(definition)
	return `${formatPluginDefinitionReference(canonical)}#${key}`
}

/** Parse a canonical permission scope identifier into its optional plugin owner and scope key. */
export function parsePermissionScopeId(scopeId: string): Perm.ScopeAddress {
	if (typeof scopeId !== 'string' || scopeId.length === 0) {
		throw new TypeError('Permission scope id must be a non-empty string')
	}
	const hashIndex = scopeId.indexOf('#')
	if (hashIndex === -1) {
		if (!isPermissionName(scopeId)) {
			throw new TypeError(`Invalid permission scope id: ${scopeId}`)
		}
		return Object.freeze({ key: scopeId })
	}
	const key = scopeId.slice(hashIndex + 1)
	if (!isPermissionName(key)) {
		throw new TypeError(`Invalid permission scope key in scope id: ${scopeId}`)
	}
	const definition = parsePluginDefinitionReference(scopeId.slice(0, hashIndex))
	return Object.freeze({ definition, key })
}

export interface ScopeIdentity {
	readonly scopeId: string
	readonly definition: PluginDefinitionAddress | undefined
	readonly key: string
	readonly codec: ScopeCodec
}

// Membership in these maps distinguishes static declarations from lookalike wire values.
export const scopeDefinitions: WeakMap<object, ScopeIdentity> = /* @__PURE__ */ new WeakMap()
export const actionOwners: WeakMap<Perm.Action, string> = /* @__PURE__ */ new WeakMap()
export const declarationOwners: WeakMap<object, string> = /* @__PURE__ */ new WeakMap()

export function scopeIdentity(scope: Perm.Scope<any>): ScopeIdentity {
	const identity = scopeDefinitions.get(scope)
	if (!identity) {
		throw new TypeError(
			'Expected a scope from definePluginPermissions or defineRootPermissionScope',
		)
	}
	return identity
}
