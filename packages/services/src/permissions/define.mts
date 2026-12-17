import {
	formatPluginDefinitionReference,
	type BasePlugin,
	type PluginDefinitionAddress,
	type PluginRef,
} from '@pluxel/core'
import { isPluginRef } from '@pluxel/core/internal'
import { isWellFormedText, requireRecord, requireText, scopeCodec } from './codec.ts'
import {
	actionOwners,
	declarationOwners,
	isPermissionName,
	parsePermissionActionName,
	parsePermissionActionPattern,
	scopeDefinitions,
	scopeIdentity,
} from './definition.ts'
import { createScopeEntry } from './scope-entry.ts'
import { createSelector, MAX_SCOPE_VALUES } from './selector.ts'
import type { Perm } from './token.ts'

interface PermissionOwner {
	readonly definition: PluginDefinitionAddress
	readonly definitionKey: string
}

const actionFields = ['label', 'description', 'defaultEffect', 'scopes'] as const
const scopeOptionFields = ['label', 'description'] as const
const scopeTableEntryFields = ['type', ...scopeOptionFields] as const
const rootScopeFields = ['key', 'type', ...scopeOptionFields] as const
const pluginSpecFields = ['scopes', 'actions'] as const

function dataValue(source: object, key: PropertyKey, label: string): unknown {
	const property = Object.getOwnPropertyDescriptor(source, key)
	if (!property?.enumerable || !('value' in property)) {
		throw new TypeError(`Expected an enumerable data property at ${label}.${String(key)}`)
	}
	return property.value
}

function declarationFields<T>(source: T, label: string, allowed?: readonly string[]): T {
	requireRecord(source, label)
	const record = Object.create(null)
	for (const key of Reflect.ownKeys(source)) {
		if (typeof key !== 'string' || (allowed && !allowed.includes(key))) {
			throw new TypeError(`Unexpected ${label} field: ${String(key)}`)
		}
		record[key] = dataValue(source, key, label)
	}
	return record
}

function requirePermissionText(value: unknown, kind: string, target: string): Perm.Text {
	if (typeof value !== 'function' && !isWellFormedText(value)) {
		throw new TypeError(`${target} requires a non-empty, well-formed ${kind}`)
	}
	return value as Perm.Text
}

function buildScopeDef<const Key extends string, Type extends Perm.ScopeType>(
	owner: PermissionOwner | undefined,
	key: Key,
	type: Type,
	options?: Perm.ScopeOptions,
): Perm.Scope<Perm.ScopeValueFor<Type>, Key> {
	if (!isPermissionName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	const codec = scopeCodec(type)
	const definition = owner?.definition
	const scopeId = owner ? `${owner.definitionKey}#${key}` : key
	const identity = Object.freeze({ definition, key, scopeId, codec })
	const raw: Record<string, unknown> = { key, type, definition, scopeId }
	const { label, description } = options ?? {}
	const target = `Permission scope ${key}`
	if (label !== undefined) raw.label = requirePermissionText(label, 'label', target)
	if (description !== undefined) {
		raw.description = requirePermissionText(description, 'description', target)
	}

	raw.eq = (value: Perm.ScopeValue): Perm.ScopeSelector =>
		createSelector([{ scope: identity, values: [codec.normalize(value)] }])
	raw.oneOf = (values: readonly Perm.ScopeValue[]): Perm.ScopeSelector => {
		if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SCOPE_VALUES) {
			throw new TypeError(`oneOf requires 1 to ${MAX_SCOPE_VALUES} values`)
		}
		const normalized = new Set<Perm.ScopeValue>()
		const count = values.length
		for (let index = 0; index < count; index++) normalized.add(codec.normalize(values[index]))
		return createSelector([{ scope: identity, values: [...normalized] }])
	}
	raw.of = (value: Perm.ScopeValue): Perm.ScopeEntry => createScopeEntry(def, value)

	const def = Object.freeze(raw) as unknown as Perm.Scope<Perm.ScopeValueFor<Type>, Key>
	scopeDefinitions.set(def, identity)
	return def
}

function buildScopeTable<Scopes extends Perm.ScopeTypes>(
	owner: PermissionOwner,
	table: Perm.ScopeTableInput<Scopes>,
): Perm.ScopeTableDef<Scopes> {
	const declared: Record<string, Perm.Scope<any>> = Object.create(null)
	const scopes = declarationFields(table, 'Permission scope table')
	for (const key of Object.keys(scopes)) {
		const entry = declarationFields(scopes[key]!, `permission scope ${key}`, scopeTableEntryFields)
		declared[key] = buildScopeDef(owner, key, entry.type, entry)
	}
	return Object.freeze(declared) as Perm.ScopeTableDef<Scopes>
}

function normalizeActionScopes(
	action: string,
	actionScopes: readonly unknown[] | undefined,
	localScopes: Readonly<Record<string, Perm.Scope<any>>>,
): readonly Perm.Scope<any>[] | undefined {
	if (actionScopes === undefined) return undefined
	if (!Array.isArray(actionScopes)) {
		throw new TypeError(`Permission action ${action} scopes must be an array`)
	}
	if (Reflect.ownKeys(actionScopes).length !== actionScopes.length + 1) {
		throw new TypeError(`Permission action ${action} scopes must contain only array items`)
	}
	const deduped: Perm.Scope<any>[] = []
	const seen = new Set<Perm.Scope<any>>()
	for (let index = 0; index < actionScopes.length; index++) {
		const item = dataValue(actionScopes, index, `Permission action ${action} scopes`)
		let definition: Perm.Scope<any>
		if (typeof item === 'string') {
			if (!Object.hasOwn(localScopes, item)) {
				throw new TypeError(
					`Unknown local scope "${item}" referenced by permission action ${action}`,
				)
			}
			definition = localScopes[item]!
		} else {
			definition = item as Perm.Scope<any>
			scopeIdentity(definition)
		}
		if (seen.has(definition)) continue
		seen.add(definition)
		deduped.push(definition)
	}
	return deduped.length > 0 ? Object.freeze(deduped) : undefined
}

function buildActionTable<Actions extends string | number>(
	owner: PermissionOwner,
	table: Perm.PluginActionTableInput<Actions>,
	localScopes: Readonly<Record<string, Perm.Scope<any>>>,
): Perm.ActionTableDef<Actions> {
	const actions = declarationFields(table, 'Permission action table')
	const declared: Record<string, Perm.Action> = Object.create(null)
	for (const action of Object.keys(actions)) {
		parsePermissionActionName(action)
		const entry = declarationFields(
			actions[action as keyof typeof actions]!,
			`permission action ${action}`,
			actionFields,
		)
		const { label, description, defaultEffect, scopes: actionScopes } = entry
		if (defaultEffect !== 'allow' && defaultEffect !== 'deny') {
			throw new TypeError(`Permission action ${action} requires defaultEffect: allow or deny`)
		}
		requirePermissionText(description, 'description', `Permission action ${action}`)
		if (label !== undefined) {
			requirePermissionText(label, 'label', `Permission action ${action}`)
		}
		const normalizedScopes = normalizeActionScopes(action, actionScopes, localScopes)
		const raw = {
			definition: owner.definition,
			action,
			description,
			defaultEffect,
			...(label !== undefined && { label }),
			...(normalizedScopes !== undefined && { scopes: normalizedScopes }),
		}
		const actionDef = Object.freeze(raw) as unknown as Perm.Action
		actionOwners.set(actionDef, owner.definitionKey)
		declared[action] = actionDef
	}
	return Object.freeze(declared) as Perm.ActionTableDef<Actions>
}

/** Define a Host-root global scope (not owned by any Plugin). */
export function defineRootPermissionScope<const Key extends string, Type extends Perm.ScopeType>(
	input: Perm.RootScopeInput<Key, Type>,
): Perm.Scope<Perm.ScopeValueFor<Type>, Key> {
	const entry = declarationFields(input, 'Root permission scope', rootScopeFields)
	return buildScopeDef(undefined, entry.key, entry.type, entry)
}

/** Bind scopes and actions to a module-level PluginRef without loading or registering the Plugin. */
export function definePluginPermissions<
	Owner extends BasePlugin,
	const Scopes extends Perm.ScopeTypes = Record<never, never>,
	const Actions extends string | number = never,
>(
	owner: PluginRef<Owner>,
	spec: {
		readonly scopes?: Perm.ScopeTableInput<Scopes>
		readonly actions?: Perm.PluginActionTableInput<
			Actions,
			NoInfer<Perm.PermissionName<keyof Scopes>>
		>
	},
): Perm.PluginDeclaration<Scopes, Actions> {
	if (!isPluginRef(owner)) {
		throw new TypeError(
			'Expected a PluginRef from definePluginRef<Plugin>() that owns these permissions',
		)
	}
	const definition = owner.definitionAddress()
	const identity = { definition, definitionKey: formatPluginDefinitionReference(definition) }
	const { scopes = Object.create(null), actions = Object.create(null) } = declarationFields(
		spec,
		'Plugin permission declaration',
		pluginSpecFields,
	)
	const declaredScopes = buildScopeTable<Scopes>(identity, scopes)
	const declaredActions = buildActionTable<Actions>(identity, actions, declaredScopes)
	function pattern(value: string): Perm.ActionPattern {
		return Object.freeze({
			definition,
			pattern: parsePermissionActionPattern(value),
		}) as Perm.ActionPattern
	}
	const declaration = Object.freeze({
		definition,
		scopes: declaredScopes,
		actions: declaredActions,
		pattern,
		all: pattern('*'),
	}) as unknown as Perm.PluginDeclaration<Scopes, Actions>
	declarationOwners.set(declaration, identity.definitionKey)
	return declaration
}

/** Define the canonical identity encoding for a trusted source of subjects. */
export function definePermissionSubject<Type extends Perm.ScopeType>(
	prefix: string,
	type: Type,
): Perm.Subject<Perm.ScopeValueFor<Type>> {
	requireText(prefix, 'Subject prefix')
	if (prefix.includes(':')) throw new TypeError('Subject prefix must not contain a colon')
	const codec = scopeCodec(type)
	return Object.freeze({
		prefix,
		key(value: Perm.ScopeValueFor<Type>) {
			return `${prefix}:${codec.encodeText(value)}`
		},
		parse(text: string) {
			if (typeof text !== 'string') return undefined
			const separator = text.indexOf(':')
			if (separator < 0 || text.slice(0, separator) !== prefix) return undefined
			try {
				return codec.decodeText(text.slice(separator + 1)) as Perm.ScopeValueFor<Type>
			} catch (error) {
				if (error instanceof TypeError) return undefined
				throw error
			}
		},
	})
}
