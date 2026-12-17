import { scopeIdentity, type ScopeIdentity } from './definition.ts'
import type { Perm } from './token.ts'

// Bind once inside the class so neither the entry nor its constructor exposes private data.
export let readScopeEntry: (entry: unknown) => ScopeValueCell | undefined
export let cellScope: (cell: ScopeValueCell) => ScopeIdentity
export let cellValue: (cell: ScopeValueCell) => Perm.ScopeValue

/** Unforgeable, zero-public-property carrier for a normalized scope value. */
export class ScopeValueCell {
	readonly #scope: ScopeIdentity
	readonly #value: Perm.ScopeValue

	constructor(scope: ScopeIdentity, value: Perm.ScopeValue) {
		this.#scope = scope
		this.#value = value
	}

	static {
		Object.freeze(this.prototype)
		readScopeEntry = (entry) =>
			entry && typeof entry === 'object' && #scope in entry ? (entry as ScopeValueCell) : undefined
		cellScope = (cell) => cell.#scope
		cellValue = (cell) => cell.#value
	}
}

export function createScopeEntry(
	definition: Perm.Scope<any>,
	value: Perm.ScopeValue,
): Perm.ScopeEntry {
	const scope = scopeIdentity(definition)
	return Object.freeze(
		new ScopeValueCell(scope, scope.codec.normalize(value)),
	) as unknown as Perm.ScopeEntry
}

export function requireScopeEntry(entry: unknown): ScopeValueCell {
	const cell = readScopeEntry(entry)
	if (!cell) throw new TypeError('Expected a permission scope entry created with scope.of(value)')
	return cell
}

export function encodeScopeResource(cell: ScopeValueCell): Perm.ScopeResource {
	const scope = cellScope(cell)
	const { definition, key } = scope
	const text = scope.codec.encodeText(cellValue(cell))
	return Object.freeze(
		definition === undefined ? { key, value: text } : { definition, key, value: text },
	)
}
