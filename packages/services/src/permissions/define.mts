import { isWellFormedText, requireFields, requireRecord, requireText, scopeCodec } from './codec.ts'
import {
	actionDefs,
	actionPatternDefs,
	createOwnerResolver,
	definitionCodec,
	isActionName,
	isActionPattern,
	isScopeName,
	pluginDeclarations,
	scopeDefinitions,
	scopeIdentity,
	type ResolvedOwner,
} from './definition.ts'
import { createScopeEntry } from './scope-entry.ts'
import { createSelector, MAX_SCOPE_VALUES } from './selector.ts'
import type { Perm } from './token.ts'

const actionFields = ['label', 'description', 'defaultEffect', 'scopes'] as const
const scopeOptionFields = ['label', 'description'] as const
const scopeTableEntryFields = ['type', ...scopeOptionFields] as const
const pluginSpecFields = ['scopes', 'actions'] as const

function requirePermissionText(value: unknown, kind: string, target: string): Perm.Text {
	if (typeof value !== 'function' && !isWellFormedText(value)) {
		throw new TypeError(`${target} requires a non-empty, well-formed ${kind}`)
	}
	return value as Perm.Text
}

function buildScopeDef<const Key extends string, Type extends Perm.ScopeType>(
	resolveOwner: (() => ResolvedOwner) | undefined,
	key: Key,
	type: Type,
	options?: Perm.ScopeOptions,
): Perm.Scope<Perm.ScopeValueFor<Type>, Key> {
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	const codec = scopeCodec(type)
	const raw: Record<string, unknown> = { key, type }
	const { label, description } = options ?? {}
	const target = `Permission scope ${key}`
	if (label !== undefined) raw.label = requirePermissionText(label, 'label', target)
	if (description !== undefined) {
		raw.description = requirePermissionText(description, 'description', target)
	}

	let def!: Perm.Scope<Perm.ScopeValueFor<Type>, Key>
	raw.eq = (value: Perm.ScopeValue): Perm.ScopeSelector =>
		createSelector([{ scope: scopeIdentity(def), values: [codec.normalize(value)] }])
	raw.oneOf = (values: readonly Perm.ScopeValue[]): Perm.ScopeSelector => {
		if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SCOPE_VALUES) {
			throw new TypeError(`oneOf requires 1 to ${MAX_SCOPE_VALUES} values`)
		}
		const normalized = new Set<Perm.ScopeValue>()
		const count = values.length
		for (let index = 0; index < count; index++) normalized.add(codec.normalize(values[index]))
		return createSelector([{ scope: scopeIdentity(def), values: [...normalized] }])
	}
	raw.of = (value: Perm.ScopeValue): Perm.ScopeEntry => createScopeEntry(def, value)

	if (resolveOwner) {
		let cachedScopeId: string | undefined
		Object.defineProperties(raw, {
			definition: {
				enumerable: true,
				get: () => resolveOwner().definition,
			},
			scopeId: {
				enumerable: true,
				get: () => (cachedScopeId ??= `${resolveOwner().definitionKey}#${key}`),
			},
		})
	} else {
		Object.defineProperties(raw, {
			definition: {
				enumerable: true,
				value: undefined,
			},
			scopeId: {
				enumerable: true,
				value: key,
			},
		})
	}

	def = Object.freeze(raw) as unknown as Perm.Scope<Perm.ScopeValueFor<Type>, Key>
	scopeDefinitions.set(def, { codec, owner: resolveOwner })
	return def
}

function buildScopeTable<Scopes extends Perm.ScopeTypes>(
	resolveOwner: () => ResolvedOwner,
	table: Perm.ScopeTableInput<Scopes>,
): Perm.ScopeTableDef<Scopes> {
	requireRecord(table, 'Permission scope table')
	const declared: Record<string, Perm.Scope<any>> = Object.create(null)
	for (const key of Reflect.ownKeys(table)) {
		if (typeof key !== 'string') throw new TypeError('Permission scope key must be a string')
		const entry = table[key]!
		requireFields(entry, scopeTableEntryFields, `permission scope ${key}`)
		declared[key] = buildScopeDef(resolveOwner, key, entry.type, entry)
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
	const deduped: Perm.Scope<any>[] = []
	const seen = new Set<Perm.Scope<any>>()
	for (let index = 0; index < actionScopes.length; index++) {
		const item = actionScopes[index]
		let definition: Perm.Scope<any>
		if (typeof item === 'string') {
			if (!Object.hasOwn(localScopes, item)) {
				throw new TypeError(
					`Unknown local scope "${item}" referenced by permission action ${action}`,
				)
			}
			definition = localScopes[item]!
		} else {
			if (!item || typeof item !== 'object') {
				throw new TypeError(
					'Expected a scope from definePluginPermissions or defineRootPermissionScope',
				)
			}
			definitionCodec(item)
			definition = item as Perm.Scope<any>
		}
		if (seen.has(definition)) continue
		seen.add(definition)
		deduped.push(definition)
	}
	return deduped.length > 0 ? Object.freeze(deduped) : undefined
}

function buildActionTable<Actions extends string | number>(
	resolveOwner: () => ResolvedOwner,
	table: Perm.PluginActionTableInput<Actions>,
	localScopes: Readonly<Record<string, Perm.Scope<any>>>,
): Perm.ActionTableDef<Actions> {
	requireRecord(table, 'Permission action table')
	const declared: Record<string, Perm.Action> = Object.create(null)
	for (const action of Reflect.ownKeys(table)) {
		if (!isActionName(action)) {
			throw new TypeError(`Invalid permission action: ${String(action)}`)
		}
		const entry = table[action as keyof typeof table]!
		requireFields(entry, actionFields, `permission action ${action}`)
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
			action,
			description,
			defaultEffect,
			...(label !== undefined && { label }),
			...(normalizedScopes !== undefined && { scopes: normalizedScopes }),
		}
		Object.defineProperty(raw, 'definition', {
			enumerable: true,
			get: () => resolveOwner().definition,
		})
		const actionDef = Object.freeze(raw) as unknown as Perm.Action
		actionDefs.set(actionDef, { owner: resolveOwner, action })
		declared[action] = actionDef
	}
	return Object.freeze(declared) as Perm.ActionTableDef<Actions>
}

function buildPattern(resolveOwner: () => ResolvedOwner, value: string): Perm.ActionPattern {
	if (!isActionPattern(value)) {
		throw new TypeError(`Invalid permission action pattern: ${String(value)}`)
	}
	const raw: Record<string, unknown> = { pattern: value }
	Object.defineProperty(raw, 'definition', {
		enumerable: true,
		get: () => resolveOwner().definition,
	})
	const def = Object.freeze(raw) as unknown as Perm.ActionPattern
	actionPatternDefs.set(def, { owner: resolveOwner, pattern: value })
	return def
}

/** Define a Host-root global scope (not owned by any Plugin). */
export function defineRootPermissionScope<const Key extends string, Type extends Perm.ScopeType>(
	key: Key,
	type: Type,
	options?: Perm.ScopeOptions,
): Perm.Scope<Perm.ScopeValueFor<Type>, Key> {
	if (options !== undefined) requireFields(options, scopeOptionFields, 'Permission scope options')
	return buildScopeDef(undefined, key, type, options)
}

/** Define a Plugin's scopes, actions, and action patterns in a single owner-bound declaration. */
export function definePluginPermissions<
	const Scopes extends Perm.ScopeTypes = Record<never, never>,
	const Actions extends string | number = never,
>(
	owner: Perm.PluginOwner,
	spec: {
		readonly scopes?: Perm.ScopeTableInput<Scopes>
		readonly actions?: Perm.PluginActionTableInput<
			Actions,
			NoInfer<Perm.PermissionName<keyof Scopes>>
		>
	},
): Perm.PluginDeclaration<Scopes, Actions> {
	const resolveOwner = createOwnerResolver(owner)
	requireFields(spec, pluginSpecFields, 'Plugin permission declaration')
	const declaredScopes = buildScopeTable<Scopes>(
		resolveOwner,
		spec.scopes === undefined ? Object.create(null) : spec.scopes,
	)
	const declaredActions = buildActionTable<Actions>(
		resolveOwner,
		spec.actions === undefined ? Object.create(null) : spec.actions,
		declaredScopes,
	)
	const patternFn = (value: string): Perm.ActionPattern => buildPattern(resolveOwner, value)
	const all = patternFn('*')
	const declaration = Object.freeze({
		scopes: declaredScopes,
		actions: declaredActions,
		pattern: patternFn,
		all,
	}) as unknown as Perm.PluginDeclaration<Scopes, Actions>
	pluginDeclarations.set(declaration, { owner: resolveOwner })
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
