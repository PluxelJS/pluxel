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
	type ScopeType,
	type ScopeValue,
} from './codec.ts'
import {
	contextValuesForHost,
	createCommittedContext,
	createScopeCell,
	type ContextValues,
	type ScopeCell,
	type ScopeValues,
} from './context.ts'
import {
	formatScopeId,
	isScopeName,
	requireScopeDefMeta,
	type ActionDescription,
	type ScopeAddress,
	type ScopeDef,
} from './definition.ts'
import {
	createScopeRecord,
	createSelector,
	MAX_SCOPE_VALUES,
	readScopeKey,
	readSelector,
	tryReadScopeKey,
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
	readonly label?: ActionDescription
	readonly description?: ActionDescription
}

export interface ScopeCatalogListEntry {
	readonly scopeId: string
	readonly definition?: PluginDefinitionAddress
	readonly key: string
	readonly codec: ScopeCodecName
	readonly label?: ActionDescription
	readonly description?: ActionDescription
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

function sameScopeSpec(
	left: {
		readonly type: ScopeType
		readonly label?: ActionDescription
		readonly description?: ActionDescription
	},
	right: {
		readonly type: ScopeType
		readonly label?: ActionDescription
		readonly description?: ActionDescription
	},
): boolean {
	return (
		left.type === right.type && left.label === right.label && left.description === right.description
	)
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

class CommittedScopeCatalog implements ScopeCatalog {
	readonly #scopes: ReadonlyMap<string, ScopeRecord>
	readonly #entries: ReadonlyMap<string, ScopeCatalogEntry>
	readonly #list: ReturnType<ScopeCatalog['list']>
	readonly #owner: object
	readonly #resolvedDefs = new WeakMap<object, ScopeRecord | null>()
	readonly #resolvedValues = new WeakMap<ScopeValues, ContextValues>()

	constructor(owner: object, scopes: ReadonlyMap<string, ScopeRecord>) {
		this.#owner = owner
		this.#scopes = scopes
		const entries = new Map<string, ScopeCatalogEntry>()
		const list: ScopeCatalogListEntry[] = []
		for (const [scopeId, scope] of scopes) {
			const entry: {
				scopeId: string
				definition?: PluginDefinitionAddress
				key: string
				ordinal: number
				codec: ScopeCodec
				label?: ActionDescription
				description?: ActionDescription
			} = { scopeId, key: scope.keyName, ordinal: scope.ordinal, codec: scope.codec }
			const item: {
				scopeId: string
				definition?: PluginDefinitionAddress
				key: string
				codec: ScopeCodecName
				label?: ActionDescription
				description?: ActionDescription
			} = { scopeId, key: scope.keyName, codec: scope.codecName }
			if (scope.definition !== undefined) {
				entry.definition = scope.definition
				item.definition = scope.definition
			}
			if (scope.label !== undefined) {
				entry.label = scope.label
				item.label = scope.label
			}
			if (scope.description !== undefined) {
				entry.description = scope.description
				item.description = scope.description
			}
			entries.set(scopeId, Object.freeze(entry))
			list.push(Object.freeze(item))
		}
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
		let firstId: string | undefined
		const seen = count > 2 ? new Set<string>() : undefined
		for (let index = 0; index < count; index++) {
			const input: Perm.ScopeResource = scopes[index]!
			requireFields(input, scopeResourceFields, 'permission scope resource')
			let scope: ScopeRecord
			if (seen) {
				scope = this.#requireScope(input.definition, input.key, seen)
			} else {
				const { scopeId } = resolveDtoScopeAddress(input.definition, input.key)
				if (scopeId === firstId) throw new TypeError(`Duplicate scope key: ${scopeId}`)
				const found = this.#scopes.get(scopeId)
				if (!found) throw new TypeError(`Unknown permission scope key: ${scopeId}`)
				firstId = scopeId
				scope = found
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
		const cached = this.#resolvedValues.get(values)
		if (cached) return cached
		const resolved = values.resolveDeferred(this.#owner, (def, codec) =>
			this.#resolveDef(def, codec),
		)
		this.#resolvedValues.set(values, resolved)
		return resolved
	}

	#resolveDef(def: ScopeDef<ScopeValue>, codec: ScopeCodec): ScopeRecord | null {
		const cached = this.#resolvedDefs.get(def)
		if (cached !== undefined) return cached
		const found = this.#scopes.get(def.scopeId)
		const record = found && found.reservations === -1 && found.codec === codec ? found : null
		this.#resolvedDefs.set(def, record)
		return record
	}

	#requireScope(
		definition: PluginDefinitionAddress | undefined,
		key: unknown,
		seen: Set<string>,
	): ScopeRecord {
		const { scopeId } = resolveDtoScopeAddress(definition, key)
		if (seen.has(scopeId)) throw new TypeError(`Duplicate scope key: ${scopeId}`)
		const scope = this.#scopes.get(scopeId)
		if (!scope) throw new TypeError(`Unknown permission scope key: ${scopeId}`)
		seen.add(scopeId)
		return scope
	}
}

/** Candidate keys share identity by canonical scopeId and spec until committed or released. */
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
		let scope = candidates.find((candidate) => sameScopeSpec(candidate, definition))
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
				definition.label,
				definition.description,
			)
			candidates.push(scope)
		}
		return scope as unknown as ScopeRegistration & { readonly key: Perm.ScopeKey<Value, Key> }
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
		return new CommittedScopeCatalog(this.#owner, scopes)
	}

	contextStatus(context: Perm.Context): 'ready' | 'pending' {
		return contextValuesForHost(context, this.#owner).status()
	}

	assertKey(key: unknown): ScopeRecord {
		const scope = readScopeKey(key)
		if (scope.owner !== this.#owner) throw new TypeError('Permission scope belongs to another Host')
		return scope
	}

	assertScopeRef(ref: unknown): void {
		const scope = tryReadScopeKey(ref)
		if (scope) {
			this.assertKey(ref)
			return
		}
		requireScopeDefMeta(ref)
	}
}
