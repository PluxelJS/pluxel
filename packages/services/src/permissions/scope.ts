import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import {
	requireFields,
	requireText,
	type ScopeCodec,
	type ScopeCodecName,
	type ScopeValue,
} from './codec.ts'
import {
	contextValuesForHost,
	createCommittedContext,
	createScopeCell,
	type ContextValues,
	type DeferredScopeResolver,
	type ScopeCell,
} from './context.ts'
import {
	formatScopeId,
	isScopeName,
	requireScopeDefMeta,
	type PermissionText,
	type ScopeAddress,
	type ScopeDef,
	type ScopeDefMeta,
} from './definition.ts'
import {
	createScopeRecord,
	createSelector,
	MAX_SCOPE_VALUES,
	readScopeKey,
	readSelector,
	type ScopeRecord,
	type ScopeRegistration,
	type ScopeTerm,
} from './scope-key.ts'
import { PermissionEngineError, type Perm, type PermissionEngine } from './token.ts'

export type { ScopeValue } from './codec.ts'
export type { ScopeAddress, ScopeDef } from './definition.ts'
export type { ScopeRegistration } from './scope-key.ts'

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
	resource(input: Perm.ScopeResource): Perm.ScopeResource
	contextFromDto(
		subjectKey: string,
		scopes?: readonly Perm.ScopeResource[],
		signal?: AbortSignal,
	): Perm.Context
	contextValues(context: Perm.Context): ContextValues
}

const scopeResourceFields = ['definition', 'key', 'value'] as const
const scopeTermFields = ['definition', 'key', 'values'] as const
const emptySelector: PermissionEngine.ScopeSelectorDto = /* @__PURE__ */ Object.freeze([])

function compareScopeId(first: { scopeId: string }, second: { scopeId: string }): number {
	return first.scopeId < second.scopeId ? -1 : first.scopeId > second.scopeId ? 1 : 0
}

function resolveDtoScopeAddress(
	definition: PluginDefinitionAddress | undefined,
	key: unknown,
): {
	readonly definition?: PluginDefinitionAddress
	readonly key: string
	readonly scopeId: string
} {
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	if (definition === undefined) {
		return { key, scopeId: key }
	}
	const canonical = parsePluginDefinitionAddress(definition)
	return {
		definition: canonical,
		key,
		scopeId: `${formatPluginDefinitionReference(canonical)}#${key}`,
	}
}

class CommittedScopeCatalog implements ScopeCatalog, DeferredScopeResolver {
	readonly #scopes: ReadonlyMap<string, ScopeRecord>
	readonly #rootScopes: ReadonlyMap<string, ScopeRecord>
	readonly #byDefinition = new WeakMap<PluginDefinitionAddress, Map<string, ScopeRecord>>()
	readonly #entries: ReadonlyMap<string, ScopeCatalogEntry>
	readonly #list: ReturnType<ScopeCatalog['list']>
	readonly #owner: object
	readonly #resolvedDefs = new WeakMap<object, ScopeRecord | null>()

	constructor(
		owner: object,
		scopes: ReadonlyMap<string, ScopeRecord>,
		registrations: ReadonlyMap<string, ScopeRegistration>,
	) {
		this.#owner = owner
		this.#scopes = scopes
		const rootScopes = new Map<string, ScopeRecord>()
		const entries = new Map<string, ScopeCatalogEntry>()
		const list: ScopeCatalogListEntry[] = []
		for (const [scopeId, scope] of scopes) {
			if (scope.definition === undefined) {
				rootScopes.set(scope.keyName, scope)
			} else {
				let byKey = this.#byDefinition.get(scope.definition)
				if (!byKey) this.#byDefinition.set(scope.definition, (byKey = new Map()))
				byKey.set(scope.keyName, scope)
			}
			const { label, description } = registrations.get(scopeId)!
			const entry: {
				scopeId: string
				definition?: PluginDefinitionAddress
				key: string
				ordinal: number
				codec: ScopeCodec
				label?: PermissionText
				description?: PermissionText
			} = { scopeId, key: scope.keyName, ordinal: scope.ordinal, codec: scope.codec }
			const item: {
				scopeId: string
				definition?: PluginDefinitionAddress
				key: string
				codec: ScopeCodecName
				label?: PermissionText
				description?: PermissionText
			} = { scopeId, key: scope.keyName, codec: scope.codecName }
			if (scope.definition !== undefined) {
				entry.definition = scope.definition
				item.definition = scope.definition
			}
			if (label !== undefined) {
				entry.label = label
				item.label = label
			}
			if (description !== undefined) {
				entry.description = description
				item.description = description
			}
			entries.set(scopeId, Object.freeze(entry))
			list.push(Object.freeze(item))
		}
		this.#rootScopes = rootScopes
		this.#entries = entries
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
		if (typeof address === 'string') return this.#entries.get(address)
		if (!address || typeof address !== 'object') return undefined
		return this.#entries.get(formatScopeId(address.definition, address.key))
	}

	serialize(selector?: Perm.ScopeSelector): PermissionEngine.ScopeSelectorDto {
		if (selector === undefined) return emptySelector
		const pairs: [string, PermissionEngine.ScopeSelectorDto[number]][] = []
		for (const term of readSelector(selector)) {
			let scope: ScopeRecord
			if (term.kind === 'record') {
				scope = term.scope
				if (this.#scopes.get(scope.scopeId) !== scope || scope.reservations !== -1) {
					throw new TypeError(
						`Permission scope ${scope.scopeId} is outside the committed Host catalog`,
					)
				}
			} else {
				const scopeId = term.definition.scopeId
				const found = this.#scopes.get(scopeId)
				if (!found || found.reservations !== -1) {
					throw new TypeError(`Unknown permission scope: ${scopeId}`)
				}
				if (found.codec !== term.codec) {
					throw new TypeError(`Conflicting codec for permission scope: ${scopeId}`)
				}
				scope = found
			}
			const encoded = new Set<string>()
			for (const value of term.values) encoded.add(scope.codec.encodeText(value))
			const values = Object.freeze([...encoded].sort())
			const dto: PermissionEngine.ScopeSelectorDto[number] =
				scope.definition !== undefined
					? Object.freeze({ definition: scope.definition, key: scope.keyName, values })
					: Object.freeze({ key: scope.keyName, values })
			pairs.push([scope.scopeId, dto])
		}
		pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		return Object.freeze(pairs.map((pair) => pair[1]))
	}

	selectorFromDto(selector: PermissionEngine.ScopeSelectorDto): Perm.ScopeSelector {
		if (!Array.isArray(selector)) throw new TypeError('Permission selector must be an array')
		const terms: ScopeTerm[] = []
		const seen = new Set<string>()
		for (let index = 0; index < selector.length; index++) {
			const term: PermissionEngine.ScopeSelectorDto[number] = selector[index]!
			requireFields(term, scopeTermFields, 'permission selector term')
			const scope = this.#requireScope(term.definition, term.key, seen)
			const count = term.values?.length ?? 0
			if (!Array.isArray(term.values) || count < 1 || count > MAX_SCOPE_VALUES) {
				throw new TypeError(`Permission selector term requires 1 to ${MAX_SCOPE_VALUES} values`)
			}
			const decoded = new Set<ScopeValue>()
			for (let valueIndex = 0; valueIndex < count; valueIndex++) {
				decoded.add(scope.codec.decodeText(term.values[valueIndex]!))
			}
			terms.push({ kind: 'record', scope, values: [...decoded] })
		}
		return createSelector(terms)
	}

	resource(input: Perm.ScopeResource): Perm.ScopeResource {
		requireFields(input, scopeResourceFields, 'permission scope resource')
		const { definition, key, scopeId } = resolveDtoScopeAddress(input.definition, input.key)
		const value = requireText(input.value, 'Scope value')
		this.#scopes.get(scopeId)?.codec.decodeText(value)
		return Object.freeze(definition !== undefined ? { definition, key, value } : { key, value })
	}

	contextFromDto(
		subjectKey: string,
		scopes?: readonly Perm.ScopeResource[],
		signal?: AbortSignal,
	): Perm.Context {
		if (scopes === undefined) {
			return createCommittedContext(
				subjectKey,
				this.#owner,
				undefined,
				undefined,
				undefined,
				signal,
			)
		}
		if (!Array.isArray(scopes)) throw new TypeError('Permission scopes must be an array')
		const count = scopes.length
		if (count === 0) {
			return createCommittedContext(
				subjectKey,
				this.#owner,
				undefined,
				undefined,
				undefined,
				signal,
			)
		}
		let first: ScopeCell | undefined
		let second: ScopeCell | undefined
		let rest: ScopeCell[] | undefined
		let firstOrdinal = -1
		const seen = count > 2 ? new Set<number>() : undefined
		for (let index = 0; index < count; index++) {
			const input: Perm.ScopeResource = scopes[index]!
			requireFields(input, scopeResourceFields, 'permission scope resource')
			const scope = this.#lookupDtoScope(input.definition, input.key)
			if (seen) {
				if (seen.has(scope.ordinal)) throw new TypeError(`Duplicate scope key: ${scope.scopeId}`)
				seen.add(scope.ordinal)
			} else {
				if (scope.ordinal === firstOrdinal) {
					throw new TypeError(`Duplicate scope key: ${scope.scopeId}`)
				}
				firstOrdinal = scope.ordinal
			}
			const cell = createScopeCell(scope, scope.codec.decodeText(input.value))
			if (index === 0) first = cell
			else if (index === 1) second = cell
			else (rest ??= []).push(cell)
		}
		return createCommittedContext(subjectKey, this.#owner, first, second, rest, signal)
	}

	contextValues(context: Perm.Context): ContextValues {
		const values = contextValuesForHost(context, this.#owner)
		if (values.status() === 'pending') {
			throw new PermissionEngineError('NOT_READY', 'Permission context includes a pending scope')
		}
		if (!values.hasDeferred) return values
		return values.resolveForCatalog(this, this.#owner)
	}

	resolveDef(def: ScopeDef<ScopeValue>, meta: ScopeDefMeta): ScopeRecord | null {
		if (meta.lastCatalog === this) return meta.lastRecord as ScopeRecord | null
		let record = this.#resolvedDefs.get(def)
		if (record === undefined) {
			const found = this.#scopes.get(meta.scopeId())
			record = found && found.reservations === -1 && found.codec === meta.codec ? found : null
			this.#resolvedDefs.set(def, record)
		}
		meta.lastCatalog = this
		meta.lastRecord = record
		return record
	}

	#lookupDtoScope(definition: PluginDefinitionAddress | undefined, key: unknown): ScopeRecord {
		if (typeof key === 'string') {
			const fast =
				definition === undefined
					? this.#rootScopes.get(key)
					: typeof definition === 'object' && definition !== null
						? this.#byDefinition.get(definition)?.get(key)
						: undefined
			if (fast !== undefined) return fast
		}
		const { scopeId } = resolveDtoScopeAddress(definition, key)
		const scope = this.#scopes.get(scopeId)
		if (!scope) throw new TypeError(`Unknown permission scope key: ${scopeId}`)
		return scope
	}

	#requireScope(
		definition: PluginDefinitionAddress | undefined,
		key: unknown,
		seen: Set<string>,
	): ScopeRecord {
		const scope = this.#lookupDtoScope(definition, key)
		if (seen.has(scope.scopeId)) throw new TypeError(`Duplicate scope key: ${scope.scopeId}`)
		seen.add(scope.scopeId)
		return scope
	}
}

/** Candidate keys share identity by canonical scopeId and codec until committed or released. */
export class ScopeRegistry {
	readonly #owner = {}
	readonly #reserved = new Map<string, ScopeRecord[]>()
	#nextOrdinal = 0

	reserve<Value extends ScopeValue, Key extends string = string>(
		definition: ScopeDef<Value, Key>,
	): ScopeRegistration & { readonly key: Perm.ScopeKey<Value, Key> } {
		const meta = requireScopeDefMeta(definition)
		const resolvedOwner = meta.owner?.()
		const defAddress = resolvedOwner?.definition
		const scopeId = resolvedOwner
			? `${resolvedOwner.definitionKey}#${definition.key}`
			: definition.key
		let candidates = this.#reserved.get(scopeId)
		if (!candidates) this.#reserved.set(scopeId, (candidates = []))
		let scope = candidates.find((candidate) => candidate.codec === meta.codec)
		if (scope) {
			if (scope.reservations > 0) scope.reservations++
		} else {
			scope = createScopeRecord(
				this.#owner,
				this.#nextOrdinal++,
				scopeId,
				defAddress,
				definition.key,
				definition.type,
				meta.codec,
			)
			candidates.push(scope)
		}
		const { key, type } = scope
		const { label, description } = definition
		return {
			scopeId,
			type,
			key: key as Perm.ScopeKey<Value, Key>,
			...(label !== undefined && { label }),
			...(description !== undefined && { description }),
		}
	}

	release(registration: ScopeRegistration): void {
		const scope = this.assertKey(registration.key)
		if (scope.reservations === -1 || --scope.reservations !== 0) return
		const candidates = this.#reserved.get(scope.scopeId)!
		const index = candidates.indexOf(scope)
		if (index !== -1) candidates.splice(index, 1)
		if (candidates.length === 0) this.#reserved.delete(scope.scopeId)
	}

	commit(registration: ScopeRegistration): void {
		this.assertKey(registration.key).reservations = -1
	}

	snapshot(registrations: ReadonlyMap<string, ScopeRegistration>): ScopeCatalog {
		const scopes = new Map<string, ScopeRecord>()
		for (const [scopeId, registration] of registrations)
			scopes.set(scopeId, this.assertKey(registration.key))
		return new CommittedScopeCatalog(this.#owner, scopes, registrations)
	}

	contextStatus(context: Perm.Context): 'ready' | 'pending' {
		return contextValuesForHost(context, this.#owner).status()
	}

	assertKey(key: unknown): ScopeRecord {
		const scope = readScopeKey(key)
		if (scope.owner !== this.#owner) throw new TypeError('Permission scope belongs to another Host')
		return scope
	}
}
