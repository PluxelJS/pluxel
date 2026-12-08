import type { ScopeValue } from './codec.ts'
import { scopeIdentity, type ScopeDef, type ScopeIdentity } from './definition.ts'
import type { Perm } from './token.ts'

export interface ScopeValueCell {
	readonly scope: ScopeIdentity
	readonly value: ScopeValue
}

const entries = /* @__PURE__ */ new WeakMap<Perm.ScopeEntry, ScopeValueCell>()

export function createScopeEntry(definition: ScopeDef<any>, value: ScopeValue): Perm.ScopeEntry {
	const scope = scopeIdentity(definition)
	const token = Object.freeze({}) as Perm.ScopeEntry
	entries.set(token, { scope, value: scope.codec.normalize(value) })
	return token
}

export function readScopeEntry(entry: unknown): ScopeValueCell | undefined {
	return entry && typeof entry === 'object' ? entries.get(entry as Perm.ScopeEntry) : undefined
}

export function requireScopeEntry(entry: unknown): ScopeValueCell {
	const cell = readScopeEntry(entry)
	if (!cell) throw new TypeError('Expected a permission scope entry created with scope.of(value)')
	return cell
}

export function encodeScopeResource(cell: ScopeValueCell): Perm.ScopeResource {
	const { scope, value } = cell
	const { definition, key } = scope
	const text = scope.codec.encodeText(value)
	return Object.freeze(
		definition === undefined ? { key, value: text } : { definition, key, value: text },
	)
}
