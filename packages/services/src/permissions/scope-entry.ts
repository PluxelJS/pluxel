import { scopeIdentity, type ScopeIdentity } from './definition.ts'
import type { Perm } from './token.ts'

let readEntry: (entry: unknown) => ScopeValueCell | undefined
let scopeOfCell: (cell: ScopeValueCell) => ScopeIdentity
let valueOfCell: (cell: ScopeValueCell) => Perm.ScopeValue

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
		readEntry = (entry) =>
			entry && typeof entry === 'object' && #scope in entry ? (entry as ScopeValueCell) : undefined
		scopeOfCell = (cell) => cell.#scope
		valueOfCell = (cell) => cell.#value
	}
}

export function cellScope(cell: ScopeValueCell): ScopeIdentity {
	return scopeOfCell(cell)
}

export function cellValue(cell: ScopeValueCell): Perm.ScopeValue {
	return valueOfCell(cell)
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

export function readScopeEntry(entry: unknown): ScopeValueCell | undefined {
	return readEntry(entry)
}

export function requireScopeEntry(entry: unknown): ScopeValueCell {
	const cell = readEntry(entry)
	if (!cell) throw new TypeError('Expected a permission scope entry created with scope.of(value)')
	return cell
}

export function encodeScopeResource(cell: ScopeValueCell): Perm.ScopeResource {
	const scope = scopeOfCell(cell)
	const { definition, key } = scope
	const text = scope.codec.encodeText(valueOfCell(cell))
	return Object.freeze(
		definition === undefined ? { key, value: text } : { definition, key, value: text },
	)
}
