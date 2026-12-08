import { parsePluginDefinitionAddress, type PluginDefinitionAddress } from '@pluxel/core'
import {
	requireFields,
	requireText,
	type ScopeCodec,
	type ScopeCodecName,
	type ScopeValue,
} from './codec.ts'
import { createContextFromScopes, readContextScopes } from './context.ts'
import {
	formatScopeId,
	type PermissionText,
	type ScopeAddress,
	type ScopeIdentity,
} from './definition.ts'
import { encodeScopeResource, readScopeEntry, type ScopeValueCell } from './scope-entry.ts'
import { createSelector, MAX_SCOPE_VALUES, readSelector, type ScopeTerm } from './selector.ts'
import type { Perm, PermissionEngine } from './token.ts'

export interface ScopeCatalogEntry {
	readonly scopeId: string
	readonly definition?: PluginDefinitionAddress
	readonly key: string
	readonly ordinal: number
	readonly codec: Pick<ScopeCodec, 'name' | 'encodeText' | 'decodeText'>
	readonly label?: PermissionText
	readonly description?: PermissionText
}

export interface ScopeCatalogListEntry {
	readonly scopeId: string
	readonly definition?: PluginDefinitionAddress
	readonly key: string
	readonly codec: ScopeCodecName
	readonly label?: PermissionText
	readonly description?: PermissionText
}

export interface ScopeCatalog {
	list(): readonly ScopeCatalogListEntry[]
	scope(address: string | ScopeAddress): ScopeCatalogEntry | undefined
	serialize(selector?: Perm.ScopeSelector): PermissionEngine.ScopeSelectorDto
	selectorFromDto(selector: PermissionEngine.ScopeSelectorDto): Perm.ScopeSelector
	resource(input: Perm.ScopeEntry | Perm.ScopeResource): Perm.ScopeResource
	contextFromDto(
		subjectKey: string,
		scopes?: readonly Perm.ScopeResource[],
		signal?: AbortSignal,
	): Perm.Context
	contextValues(context: Perm.Context): ContextValues
}

interface ResolvedScopeValue {
	readonly ordinal: number
	readonly value: ScopeValue
}

interface ContextValues {
	readonly size: number
	at(index: number): ResolvedScopeValue
	get(ordinal: number): ScopeValue | undefined
}

export interface ScopeRegistration {
	readonly scope: ScopeIdentity
	readonly label: PermissionText | undefined
	readonly description: PermissionText | undefined
}

export interface CommittedScope extends ScopeRegistration {
	readonly ordinal: number
}

interface CatalogScope {
	readonly scope: ScopeIdentity
	readonly entry: ScopeCatalogEntry
}

const scopeResourceFields = ['definition', 'key', 'value'] as const
const scopeTermFields = ['definition', 'key', 'values'] as const
const emptySelector: PermissionEngine.ScopeSelectorDto = /* @__PURE__ */ Object.freeze([])

function compareScopeId(first: { scopeId: string }, second: { scopeId: string }): number {
	return first.scopeId < second.scopeId ? -1 : first.scopeId > second.scopeId ? 1 : 0
}

class OrdinalScopeValues implements ContextValues {
	readonly #values: readonly ResolvedScopeValue[]
	#byOrdinal: ReadonlyMap<number, ScopeValue> | undefined

	constructor(values: readonly ResolvedScopeValue[]) {
		this.#values = values
		Object.freeze(this)
	}

	static {
		Object.freeze(this.prototype)
	}

	get size(): number {
		return this.#values.length
	}

	at(index: number): ResolvedScopeValue {
		return this.#values[index]!
	}

	get(ordinal: number): ScopeValue | undefined {
		const values = this.#values
		if (values.length > 8) {
			this.#byOrdinal ??= new Map(values.map((value) => [value.ordinal, value.value]))
			return this.#byOrdinal.get(ordinal)
		}
		for (let index = 0; index < values.length; index++) {
			const cell = values[index]!
			if (cell.ordinal === ordinal) return cell.value
		}
		return undefined
	}
}

const emptyValues = /* @__PURE__ */ new OrdinalScopeValues([])

/** A Host's committed scope definitions, with ordinals local to that Host. */
export class CommittedScopeCatalog implements ScopeCatalog {
	readonly #scopes = new Map<string, CatalogScope>()
	readonly #byDefinition = new WeakMap<PluginDefinitionAddress, Map<string, CatalogScope>>()
	readonly #list: ReturnType<ScopeCatalog['list']>
	readonly #contextValues = new WeakMap<readonly ScopeValueCell[], ContextValues>()

	constructor(registrations: ReadonlyMap<string, CommittedScope>) {
		const list: ScopeCatalogListEntry[] = []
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

	list(): ReturnType<ScopeCatalog['list']> {
		return this.#list
	}

	scope(address: string | ScopeAddress): ScopeCatalogEntry | undefined {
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
			const decoded = new Set<ScopeValue>()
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
			this.#resolveScope(cell.scope)
			return encodeScopeResource(cell)
		}
		requireFields(input, scopeResourceFields, 'permission scope resource')
		const { definition: rawDefinition, key, value: rawValue } = input as Perm.ScopeResource
		const definition =
			rawDefinition === undefined ? undefined : parsePluginDefinitionAddress(rawDefinition)
		const scopeId = formatScopeId(definition, key)
		const value = requireText(rawValue, 'Scope value')
		this.#scopes.get(scopeId)?.entry.codec.decodeText(value)
		return Object.freeze(definition === undefined ? { key, value } : { definition, key, value })
	}

	contextFromDto(
		subjectKey: string,
		scopes?: readonly Perm.ScopeResource[],
		signal?: AbortSignal,
	): Perm.Context {
		const values: ScopeValueCell[] = []
		if (scopes !== undefined) {
			if (!Array.isArray(scopes)) throw new TypeError('Permission scopes must be an array')
			const seen = new Set<string>()
			for (let index = 0; index < scopes.length; index++) {
				const input: Perm.ScopeResource = scopes[index]!
				requireFields(input, scopeResourceFields, 'permission scope resource')
				const { scope, entry } = this.#requireScope(input.definition, input.key, seen)
				values.push({ scope, value: entry.codec.decodeText(input.value) })
			}
		}
		return createContextFromScopes(subjectKey, values, signal)
	}

	contextValues(context: Perm.Context): ContextValues {
		const values = readContextScopes(context)
		if (values.length === 0) return emptyValues
		const cached = this.#contextValues.get(values)
		if (cached !== undefined) return cached
		const resolved: ResolvedScopeValue[] = []
		for (const cell of values) {
			const scope = this.#resolveScope(cell.scope)
			if (scope !== undefined) {
				resolved.push(Object.freeze({ ordinal: scope.entry.ordinal, value: cell.value }))
			}
		}
		const result = resolved.length === 0 ? emptyValues : new OrdinalScopeValues(resolved)
		this.#contextValues.set(values, result)
		return result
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
		return this.#scopes.get(formatScopeId(definition, key))
	}

	#requireScope(
		definition: PluginDefinitionAddress | undefined,
		key: string,
		seen: Set<string>,
	): CatalogScope {
		const record = this.#lookupScope(definition, key)
		if (!record)
			throw new TypeError(`Unknown permission scope key: ${formatScopeId(definition, key)}`)
		const { scopeId } = record.entry
		if (seen.has(scopeId)) throw new TypeError(`Duplicate scope key: ${scopeId}`)
		seen.add(scopeId)
		return record
	}
}
