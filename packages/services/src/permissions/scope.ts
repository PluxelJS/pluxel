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
} from './context.ts'
import { definitionCodec, type ScopeDefinition } from './definition.ts'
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
import { PermissionEngineError, type PermissionEngine, type Perm } from './token.ts'

export type { ScopeValue } from './codec.ts'
export type { ScopeDefinition } from './definition.ts'
export type { ScopeRegistration } from './scope-key.ts'

export interface ScopeCatalogEntry {
	readonly key: string
	readonly ordinal: number
	readonly codec: Pick<ScopeCodec, 'name' | 'encodeText' | 'decodeText'>
}

export interface ScopeCatalog {
	list(): readonly { readonly key: string; readonly codec: ScopeCodecName }[]
	scope(name: string): ScopeCatalogEntry | undefined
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

const scopeResourceFields = ['key', 'value'] as const
const scopeTermFields = ['key', 'values'] as const
const emptySelector: PermissionEngine.ScopeSelectorDto = /* @__PURE__ */ Object.freeze([])

function compareKey(first: { key: string }, second: { key: string }): number {
	return first.key < second.key ? -1 : first.key > second.key ? 1 : 0
}

class CommittedScopeCatalog implements ScopeCatalog {
	readonly #scopes: ReadonlyMap<string, ScopeRecord>
	readonly #entries: ReadonlyMap<string, ScopeCatalogEntry>
	readonly #list: ReturnType<ScopeCatalog['list']>
	readonly #owner: object

	constructor(owner: object, scopes: ReadonlyMap<string, ScopeRecord>) {
		this.#owner = owner
		this.#scopes = scopes
		const entries = new Map<string, ScopeCatalogEntry>()
		const list: { readonly key: string; readonly codec: ScopeCodecName }[] = []
		for (const [key, scope] of scopes) {
			entries.set(key, Object.freeze({ key, ordinal: scope.ordinal, codec: scope.codec }))
			list.push(Object.freeze({ key, codec: scope.codecName }))
		}
		this.#entries = entries
		this.#list = Object.freeze(list.sort(compareKey))
		Object.freeze(this)
	}

	static {
		Object.freeze(this.prototype)
	}

	list(): ReturnType<ScopeCatalog['list']> {
		return this.#list
	}

	scope(name: string): ScopeCatalogEntry | undefined {
		return this.#entries.get(name)
	}

	serialize(selector?: Perm.ScopeSelector): PermissionEngine.ScopeSelectorDto {
		if (selector === undefined) return emptySelector
		const data: PermissionEngine.ScopeSelectorDto[number][] = []
		for (const { scope, values } of readSelector(selector)) {
			if (this.#scopes.get(scope.name) !== scope || scope.reservations !== -1) {
				throw new TypeError(`Permission scope ${scope.name} is outside the committed Host catalog`)
			}
			const encoded = new Set<string>()
			for (const value of values) encoded.add(scope.codec.encodeText(value))
			data.push(Object.freeze({ key: scope.name, values: Object.freeze([...encoded].sort()) }))
		}
		return Object.freeze(data.sort(compareKey))
	}

	selectorFromDto(selector: PermissionEngine.ScopeSelectorDto): Perm.ScopeSelector {
		if (!Array.isArray(selector)) throw new TypeError('Permission selector must be an array')
		const terms: ScopeTerm[] = []
		const names = new Set<string>()
		for (let index = 0; index < selector.length; index++) {
			const term: PermissionEngine.ScopeSelectorDto[number] = selector[index]!
			requireFields(term, scopeTermFields, 'permission selector term')
			const scope = this.#requireScope(term.key, names)
			const count = term.values?.length ?? 0
			if (!Array.isArray(term.values) || count < 1 || count > MAX_SCOPE_VALUES) {
				throw new TypeError(`Permission selector term requires 1 to ${MAX_SCOPE_VALUES} values`)
			}
			const decoded = new Set<ScopeValue>()
			for (let valueIndex = 0; valueIndex < count; valueIndex++) {
				decoded.add(scope.codec.decodeText(term.values[valueIndex]!))
			}
			terms.push({ scope, values: [...decoded] })
		}
		return createSelector(terms)
	}

	resource(input: Perm.ScopeResource): Perm.ScopeResource {
		requireFields(input, scopeResourceFields, 'permission scope resource')
		const key = requireText(input.key, 'Scope key')
		const value = requireText(input.value, 'Scope value')
		this.#scopes.get(key)?.codec.decodeText(value)
		return Object.freeze({ key, value })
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
		let firstName: string | undefined
		const names = count > 2 ? new Set<string>() : undefined
		for (let index = 0; index < count; index++) {
			const input: Perm.ScopeResource = scopes[index]!
			requireFields(input, scopeResourceFields, 'permission scope resource')
			let scope: ScopeRecord
			if (names) {
				scope = this.#requireScope(input.key, names)
			} else {
				const key = requireText(input.key, 'Scope key')
				if (key === firstName) throw new TypeError(`Duplicate scope key: ${key}`)
				const found = this.#scopes.get(key)
				if (!found) throw new TypeError(`Unknown permission scope key: ${key}`)
				firstName = key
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
		return values
	}

	#requireScope(input: string, names: Set<string>): ScopeRecord {
		const key = requireText(input, 'Scope key')
		if (names.has(key)) throw new TypeError(`Duplicate scope key: ${key}`)
		const scope = this.#scopes.get(key)
		if (!scope) throw new TypeError(`Unknown permission scope key: ${key}`)
		names.add(key)
		return scope
	}
}

/** Candidate keys share identity by name and codec until committed or released. */
export class ScopeRegistry {
	readonly #owner = {}
	readonly #reserved = new Map<string, Map<ScopeType, ScopeRecord>>()
	#nextOrdinal = 0

	reserve<Value extends ScopeValue>(
		definition: ScopeDefinition<Value>,
	): ScopeRegistration & { readonly key: Perm.ScopeKey<Value> } {
		const codec = definitionCodec(definition)
		const { key, type } = definition
		let byType = this.#reserved.get(key)
		if (!byType) this.#reserved.set(key, (byType = new Map()))
		let scope = byType.get(type)
		if (scope) {
			if (scope.reservations > 0) scope.reservations++
		} else {
			scope = createScopeRecord(this.#owner, this.#nextOrdinal++, key, type, codec)
			byType.set(type, scope)
		}
		return scope as unknown as ScopeRegistration & { readonly key: Perm.ScopeKey<Value> }
	}

	release(registration: ScopeRegistration): void {
		const scope = this.#record(registration)
		if (scope.reservations === -1 || --scope.reservations !== 0) return
		const byType = this.#reserved.get(scope.name)!
		byType.delete(scope.type)
		if (byType.size === 0) this.#reserved.delete(scope.name)
	}

	commit(registration: ScopeRegistration): void {
		this.#record(registration).reservations = -1
	}

	snapshot(registrations: ReadonlyMap<string, ScopeRegistration>): ScopeCatalog {
		const scopes = new Map<string, ScopeRecord>()
		for (const [name, registration] of registrations) scopes.set(name, this.#record(registration))
		return new CommittedScopeCatalog(this.#owner, scopes)
	}

	contextStatus(context: Perm.Context): 'ready' | 'pending' {
		return contextValuesForHost(context, this.#owner).status()
	}

	#record(registration: ScopeRegistration): ScopeRecord {
		const scope = readScopeKey(registration.key)
		if (scope.owner !== this.#owner) throw new TypeError('Permission scope belongs to another Host')
		return scope
	}
}
