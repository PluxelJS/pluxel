import {
	isWellFormedText,
	requireFields,
	requireRecord,
	requireText,
	scopeCodec,
	type ScopeType,
	type ScopeValueFor,
} from './codec.ts'
import {
	actionDeclarations,
	scopeDefinitions,
	type ActionDeclaration,
	type ActionDefinition,
	type ActionTable,
	type ScopeDefinition,
	type SubjectDefinition,
} from './definition.ts'

export type { ActionDeclaration, ScopeDefinition, SubjectDefinition } from './definition.ts'

const actionPattern = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/
const actionFields = ['action', 'description', 'defaultEffect'] as const

/** Define a plugin's actions. Registration is separate and belongs to a running Host. */
export function actions<const Table extends ActionTable>(table: Table): ActionDeclaration<Table> {
	requireRecord(table, 'Permission action table')
	const declared: Record<string, ActionDefinition> = Object.create(null)
	const names = new Set<string>()
	for (const member of Reflect.ownKeys(table)) {
		if (typeof member !== 'string') throw new TypeError('Permission action member must be a string')
		const entry = table[member]!
		requireFields(entry, actionFields, `permission action ${member}`)
		const { action, description, defaultEffect } = entry
		if (typeof action !== 'string' || !actionPattern.test(action)) {
			throw new TypeError(`Invalid permission action in ${member}`)
		}
		if (names.has(action)) throw new TypeError(`Duplicate permission action: ${action}`)
		if (defaultEffect !== 'allow' && defaultEffect !== 'deny') {
			throw new TypeError(`Permission action ${action} requires defaultEffect: allow or deny`)
		}
		if (typeof description !== 'function' && !isWellFormedText(description)) {
			throw new TypeError(
				`Permission action ${action} requires a non-empty, well-formed description`,
			)
		}
		names.add(action)
		declared[member] = Object.freeze({ action, description, defaultEffect })
	}
	actionDeclarations.add(declared)
	return Object.freeze(declared) as ActionDeclaration<Table>
}

/** Define a named, typed dimension independently of any Host. */
export function scope<Type extends ScopeType>(
	key: string,
	type: Type,
): ScopeDefinition<ScopeValueFor<Type>> {
	const definition = Object.freeze({ key: requireText(key, 'Scope key'), type })
	scopeDefinitions.set(definition, scopeCodec(type))
	return definition as unknown as ScopeDefinition<ScopeValueFor<Type>>
}

/** Define the canonical identity encoding for a trusted source of subjects. */
export function subject<Type extends ScopeType>(
	prefix: string,
	type: Type,
): SubjectDefinition<ScopeValueFor<Type>> {
	requireText(prefix, 'Subject prefix')
	if (prefix.includes(':')) throw new TypeError('Subject prefix must not contain a colon')
	const codec = scopeCodec(type)
	return Object.freeze({
		prefix,
		key(value: ScopeValueFor<Type>) {
			return `${prefix}:${codec.encodeText(value)}`
		},
		parse(text: string) {
			if (typeof text !== 'string') return undefined
			const separator = text.indexOf(':')
			if (separator < 0 || text.slice(0, separator) !== prefix) return undefined
			try {
				return codec.decodeText(text.slice(separator + 1)) as ScopeValueFor<Type>
			} catch (error) {
				if (error instanceof TypeError) return undefined
				throw error
			}
		},
	})
}
