import { parsePluginDefinitionAddress, type PluginDefinitionAddress } from '@pluxel/core'
import { requireFields, requireRecord, requireText } from './codec.ts'
import {
	createContextFromScopeValues,
	emptyScopeValues,
	readContextScopes,
	ScopeValues,
} from './context.ts'
import { formatPermissionScopeId, type ScopeIdentity } from './definition.ts'
import {
	cellScope,
	cellValue,
	encodeScopeResource,
	readScopeEntry,
	ScopeValueCell,
} from './scope-entry.ts'
import { createSelector, MAX_SCOPE_VALUES, readSelector, type ScopeTerm } from './selector.ts'
import type { Perm, PermissionEngine } from './token.ts'

export interface ScopeRegistration {
	readonly scope: ScopeIdentity
	readonly label: Perm.Text | undefined
	readonly description: Perm.Text | undefined
}

export interface CommittedScope extends ScopeRegistration {
	readonly ordinal: number
}

interface CatalogScope {
	readonly scope: ScopeIdentity
	readonly entry: PermissionEngine.ScopeCatalogEntry
}

const scopeTermFields = ['definition', 'key', 'values'] as const
const emptySelector: PermissionEngine.ScopeSelectorDto = /* @__PURE__ */ Object.freeze([])

function compareScopeId(first: { scopeId: string }, second: { scopeId: string }): number {
	return first.scopeId < second.scopeId ? -1 : first.scopeId > second.scopeId ? 1 : 0
}

function requireScopeResourceFields(input: unknown): void {
	requireRecord(input, 'permission scope resource')
	const keys = Reflect.ownKeys(input)
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!
		if (key !== 'definition' && key !== 'key' && key !== 'value') {
			throw new TypeError(`Unexpected permission scope resource field: ${String(key)}`)
		}
	}
}

class ResolvedCell implements PermissionEngine.ResolvedScopeValue {
	readonly ordinal: number
	readonly value: Perm.ScopeValue

	constructor(ordinal: number, value: Perm.ScopeValue) {
		this.ordinal = ordinal
		this.value = value
	}
}

class OrdinalScopeValues implements PermissionEngine.ScopeContextValues {
	readonly size: number
	readonly #first: ResolvedCell | undefined
	readonly #second: ResolvedCell | undefined
	readonly #rest: readonly ResolvedCell[] | undefined
	#byOrdinal: ReadonlyMap<number, Perm.ScopeValue> | undefined

	constructor(
		first: ResolvedCell | undefined,
		second: ResolvedCell | undefined,
		rest: readonly ResolvedCell[] | undefined,
	) {
		this.#first = first
		this.#second = second
		this.#rest = rest
		this.size = rest ? rest.length + 2 : second ? 2 : first ? 1 : 0
	}

	static {
		Object.freeze(this.prototype)
	}

	at(index: number): PermissionEngine.ResolvedScopeValue {
		if (index === 0) return this.#first!
		if (index === 1) return this.#second!
		return this.#rest![index - 2]!
	}

	get(ordinal: number): Perm.ScopeValue | undefined {
		const first = this.#first
		if (first === undefined) return undefined
		if (first.ordinal === ordinal) return first.value
		const second = this.#second
		if (second === undefined) return undefined
		if (second.ordinal === ordinal) return second.value
		const rest = this.#rest
		if (rest === undefined) return undefined
		if (rest.length > 6) {
			let byOrdinal = this.#byOrdinal
			if (byOrdinal === undefined) {
				const map = new Map<number, Perm.ScopeValue>()
				for (let index = 0; index < rest.length; index++) {
					const cell = rest[index]!
					map.set(cell.ordinal, cell.value)
				}
				this.#byOrdinal = byOrdinal = map
			}
			return byOrdinal.get(ordinal)
		}
		for (let index = 0; index < rest.length; index++) {
			const cell = rest[index]!
			if (cell.ordinal === ordinal) return cell.value
		}
		return undefined
	}
}

const emptyValues = /* @__PURE__ */ new OrdinalScopeValues(undefined, undefined, undefined)

/** A Host's committed scope definitions, with ordinals local to that Host. */
export class CommittedScopeCatalog implements PermissionEngine.ScopeCatalog {
	readonly #scopes = new Map<string, CatalogScope>()
	readonly #byIdentity = new Map<ScopeIdentity, number>()
	readonly #byDefinition = new WeakMap<PluginDefinitionAddress, Map<string, CatalogScope>>()
	readonly #list: ReturnType<PermissionEngine.ScopeCatalog['list']>

	constructor(registrations: ReadonlyMap<string, CommittedScope>) {
		const list: PermissionEngine.ScopeCatalogListEntry[] = []
		for (const [scopeId, registration] of registrations) {
			const { scope, ordinal, label, description } = registration
			const { definition, key, codec } = scope
			const metadata = {
				scopeId,
				key,
				...(definition !== undefined && { definition }),
				...(label !== undefined && { label }),
				...(description !== undefined && { description }),
			}
			const entry = Object.freeze({ ...metadata, ordinal, codec })
			const record: CatalogScope = { scope, entry }
			this.#scopes.set(scopeId, record)
			this.#byIdentity.set(scope, ordinal)
			if (definition !== undefined) {
				let byKey = this.#byDefinition.get(definition)
				if (!byKey) this.#byDefinition.set(definition, (byKey = new Map()))
				byKey.set(key, record)
			}
			list.push(Object.freeze({ ...metadata, codec: codec.name }))
		}
		this.#list = Object.freeze(list.sort(compareScopeId))
		Object.freeze(this)
	}

	static {
		Object.freeze(this.prototype)
	}

	list(): ReturnType<PermissionEngine.ScopeCatalog['list']> {
		return this.#list
	}

	scope(address: string | Perm.ScopeAddress): PermissionEngine.ScopeCatalogEntry | undefined {
		if (typeof address === 'string') return this.#scopes.get(address)?.entry
		if (!address || typeof address !== 'object') return undefined
		return this.#lookupScope(address.definition, address.key)?.entry
	}

	serialize(selector?: Perm.ScopeSelector): PermissionEngine.ScopeSelectorDto {
		if (selector === undefined) return emptySelector
		const pairs: [string, PermissionEngine.ScopeSelectorDto[number]][] = []
		for (const term of readSelector(selector)) {
			const { scopeId } = term.scope
			const registered = this.#resolveScope(term.scope)
			if (registered === undefined) throw new TypeError(`Unknown permission scope: ${scopeId}`)
			const { codec, definition, key } = registered.entry
			const encoded = new Set<string>()
			for (const value of term.values) encoded.add(codec.encodeText(value))
			const values = Object.freeze([...encoded].sort())
			pairs.push([
				scopeId,
				Object.freeze(definition === undefined ? { key, values } : { definition, key, values }),
			])
		}
		pairs.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		return Object.freeze(pairs.map(([, term]) => term))
	}

	selectorFromDto(selector: PermissionEngine.ScopeSelectorDto): Perm.ScopeSelector {
		if (!Array.isArray(selector)) throw new TypeError('Permission selector must be an array')
		const terms: ScopeTerm[] = []
		const seen = new Set<string>()
		for (let index = 0; index < selector.length; index++) {
			const term: PermissionEngine.ScopeSelectorDto[number] = selector[index]!
			requireFields(term, scopeTermFields, 'permission selector term')
			const { scope, entry } = this.#requireScope(term.definition, term.key, seen)
			const count = term.values?.length ?? 0
			if (!Array.isArray(term.values) || count < 1 || count > MAX_SCOPE_VALUES) {
				throw new TypeError(`Permission selector term requires 1 to ${MAX_SCOPE_VALUES} values`)
			}
			const decoded = new Set<Perm.ScopeValue>()
			for (let valueIndex = 0; valueIndex < count; valueIndex++) {
				decoded.add(entry.codec.decodeText(term.values[valueIndex]!))
			}
			terms.push({ scope, values: [...decoded] })
		}
		return createSelector(terms)
	}

	resource(input: Perm.ScopeEntry | Perm.ScopeResource): Perm.ScopeResource {
		const cell = readScopeEntry(input)
		if (cell !== undefined) {
			this.#resolveOrdinal(cellScope(cell))
			return encodeScopeResource(cell)
		}
		requireScopeResourceFields(input)
		const { definition: rawDefinition, key, value: rawValue } = input as Perm.ScopeResource
		const definition =
			rawDefinition === undefined ? undefined : parsePluginDefinitionAddress(rawDefinition)
		const scopeId = formatPermissionScopeId(
			definition === undefined ? { key } : { definition, key },
		)
		const value = requireText(rawValue, 'Scope value')
		this.#scopes.get(scopeId)?.entry.codec.decodeText(value)
		return Object.freeze(definition === undefined ? { key, value } : { definition, key, value })
	}

	contextFromDto(subjectKey: string, options?: PermissionEngine.ContextDtoOptions): Perm.Context {
		if (options === undefined) {
			return createContextFromScopeValues(subjectKey, emptyScopeValues, undefined)
		}
		requireRecord(options, 'permission context option')
		const keys = Reflect.ownKeys(options)
		for (let index = 0; index < keys.length; index++) {
			const key = keys[index]!
			if (key !== 'scopes' && key !== 'signal') {
				throw new TypeError(`Unexpected permission context option field: ${String(key)}`)
			}
		}
		const { scopes, signal } = options
		if (scopes === undefined) {
			return createContextFromScopeValues(subjectKey, emptyScopeValues, signal)
		}
		if (!Array.isArray(scopes)) throw new TypeError('Permission scopes must be an array')
		const count = scopes.length
		if (count === 0) {
			return createContextFromScopeValues(subjectKey, emptyScopeValues, signal)
		}
		let first: ScopeValueCell | undefined
		let second: ScopeValueCell | undefined
		let rest: ScopeValueCell[] | undefined
		let rFirst: ResolvedCell | undefined
		let rSecond: ResolvedCell | undefined
		let rRest: ResolvedCell[] | undefined
		let firstScopeId: string | undefined
		const seen = count > 2 ? new Set<string>() : undefined
		for (let index = 0; index < count; index++) {
			const input: Perm.ScopeResource = scopes[index]!
			requireScopeResourceFields(input)
			let record: CatalogScope
			if (seen) {
				record = this.#requireScope(input.definition, input.key, seen)
			} else {
				const found = this.#lookupScope(input.definition, input.key)
				if (!found) {
					throw new TypeError(
						`Unknown permission scope key: ${formatPermissionScopeId(input.definition === undefined ? { key: input.key } : { definition: input.definition, key: input.key })}`,
					)
				}
				const { scopeId } = found.entry
				if (scopeId === firstScopeId) throw new TypeError(`Duplicate scope key: ${scopeId}`)
				firstScopeId = scopeId
				record = found
			}
			const value = record.entry.codec.decodeText(input.value)
			const cell = new ScopeValueCell(record.scope, value)
			const resolved = new ResolvedCell(record.entry.ordinal, value)
			if (index === 0) {
				first = cell
				rFirst = resolved
			} else if (index === 1) {
				second = cell
				rSecond = resolved
			} else {
				;(rest ??= []).push(cell)
				;(rRest ??= []).push(resolved)
			}
		}
		const scopeValues = new ScopeValues(
			first,
			second,
			rest,
			this,
			new OrdinalScopeValues(rFirst, rSecond, rRest),
		)
		return createContextFromScopeValues(subjectKey, scopeValues, signal)
	}

	contextValues(context: Perm.Context): PermissionEngine.ScopeContextValues {
		const values = readContextScopes(context)
		const size = values.size
		if (size === 0) return emptyValues
		const cached = values.cached(this)
		if (cached !== undefined) return cached
		let first: ResolvedCell | undefined
		let second: ResolvedCell | undefined
		let rest: ResolvedCell[] | undefined
		for (let index = 0; index < size; index++) {
			const cell = values.at(index)
			const ordinal = this.#resolveOrdinal(cellScope(cell))
			if (ordinal === undefined) continue
			const resolved = new ResolvedCell(ordinal, cellValue(cell))
			if (first === undefined) first = resolved
			else if (second === undefined) second = resolved
			else (rest ??= []).push(resolved)
		}
		const result = first === undefined ? emptyValues : new OrdinalScopeValues(first, second, rest)
		return values.cache(this, result)
	}

	#resolveOrdinal(scope: ScopeIdentity): number | undefined {
		const ordinal = this.#byIdentity.get(scope)
		if (ordinal !== undefined) return ordinal
		return this.#resolveScope(scope)?.entry.ordinal
	}

	#resolveScope(scope: ScopeIdentity): CatalogScope | undefined {
		const result = this.#scopes.get(scope.scopeId)
		if (result !== undefined && result.scope.codec.name !== scope.codec.name) {
			throw new TypeError(`Conflicting codec for permission scope: ${scope.scopeId}`)
		}
		return result
	}

	#lookupScope(
		definition: PluginDefinitionAddress | undefined,
		key: string,
	): CatalogScope | undefined {
		if (typeof key === 'string') {
			const fast =
				definition === undefined
					? this.#scopes.get(key)
					: definition !== null && typeof definition === 'object'
						? this.#byDefinition.get(definition)?.get(key)
						: undefined
			// A root key cannot contain the separator for a Plugin-owned dimension.
			if (fast !== undefined && fast.scope.definition === definition) return fast
		}
		return this.#scopes.get(
			formatPermissionScopeId(definition === undefined ? { key } : { definition, key }),
		)
	}

	#requireScope(
		definition: PluginDefinitionAddress | undefined,
		key: string,
		seen: Set<string>,
	): CatalogScope {
		const record = this.#lookupScope(definition, key)
		if (!record)
			throw new TypeError(
				`Unknown permission scope key: ${formatPermissionScopeId(definition === undefined ? { key } : { definition, key })}`,
			)
		const { scopeId } = record.entry
		if (seen.has(scopeId)) throw new TypeError(`Duplicate scope key: ${scopeId}`)
		seen.add(scopeId)
		return record
	}
}
