import {
	isWellFormedText,
	requireFields,
	requireRecord,
	requireText,
	scopeCodec,
	type ScopeType,
	type ScopeValue,
	type ScopeValueFor,
} from './codec.ts'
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
	type ActionDef,
	type ActionPatternDef,
	type ActionTableDef,
	type PermissionName,
	type PermissionText,
	type PluginActionTableInput,
	type PluginOwnerTarget,
	type PluginPermissionDeclaration,
	type ResolvedOwner,
	type ScopeDef,
	type ScopeOptions,
	type ScopeTableDef,
	type ScopeTableInput,
	type ScopeTypes,
	type SubjectDefinition,
} from './definition.ts'
import { createSelector, MAX_SCOPE_VALUES } from './selector.ts'
import type { Perm } from './token.ts'

export type {
	ActionDef,
	ActionPatternDef,
	PermissionText,
	PluginOwnerTarget,
	PluginPermissionDeclaration,
	ScopeDef,
	SubjectDefinition,
} from './definition.ts'

const actionFields = ['label', 'description', 'defaultEffect', 'scopes'] as const
const scopeOptionFields = ['label', 'description'] as const
const scopeTableEntryFields = ['type', ...scopeOptionFields] as const
const pluginSpecFields = ['scopes', 'actions'] as const

function requirePermissionText(value: unknown, kind: string, target: string): PermissionText {
	if (typeof value !== 'function' && !isWellFormedText(value)) {
		throw new TypeError(`${target} requires a non-empty, well-formed ${kind}`)
	}
	return value as PermissionText
}

function buildScopeDef<const Key extends string, Type extends ScopeType>(
	resolveOwner: (() => ResolvedOwner) | undefined,
	key: Key,
	type: Type,
	options?: ScopeOptions,
): ScopeDef<ScopeValueFor<Type>, Key> {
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

	let def!: ScopeDef<ScopeValueFor<Type>, Key>
	raw.eq = (value: ScopeValue): Perm.ScopeSelector =>
		createSelector([
			{
				kind: 'definition',
				definition: def as unknown as ScopeDef<ScopeValue>,
				codec,
				values: [codec.normalize(value)],
			},
		])
	raw.oneOf = (values: readonly ScopeValue[]): Perm.ScopeSelector => {
		if (!Array.isArray(values) || values.length === 0 || values.length > MAX_SCOPE_VALUES) {
			throw new TypeError(`oneOf requires 1 to ${MAX_SCOPE_VALUES} values`)
		}
		const normalized = new Set<ScopeValue>()
		const count = values.length
		for (let index = 0; index < count; index++) normalized.add(codec.normalize(values[index]))
		return createSelector([
			{
				kind: 'definition',
				definition: def as unknown as ScopeDef<ScopeValue>,
				codec,
				values: [...normalized],
			},
		])
	}
	raw.of = (value: ScopeValue): Perm.ScopeEntry =>
		[def, codec.normalize(value)] as unknown as Perm.ScopeEntry

	let getScopeId: () => string
	if (resolveOwner) {
		let cachedScopeId: string | undefined
		getScopeId = () => (cachedScopeId ??= `${resolveOwner().definitionKey}#${key}`)
		Object.defineProperties(raw, {
			definition: {
				enumerable: true,
				get: () => resolveOwner().definition,
			},
			scopeId: {
				enumerable: true,
				get: getScopeId,
			},
		})
	} else {
		getScopeId = () => key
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

	def = Object.freeze(raw) as unknown as ScopeDef<ScopeValueFor<Type>, Key>
	scopeDefinitions.set(def, { codec, owner: resolveOwner, scopeId: getScopeId })
	return def
}

function buildScopeTable<Scopes extends ScopeTypes>(
	resolveOwner: () => ResolvedOwner,
	table: ScopeTableInput<Scopes>,
): ScopeTableDef<Scopes> {
	requireRecord(table, 'Permission scope table')
	const declared: Record<string, ScopeDef<any>> = Object.create(null)
	for (const key of Reflect.ownKeys(table)) {
		if (typeof key !== 'string') throw new TypeError('Permission scope key must be a string')
		const entry = table[key]!
		requireFields(entry, scopeTableEntryFields, `permission scope ${key}`)
		declared[key] = buildScopeDef(resolveOwner, key, entry.type, entry)
	}
	return Object.freeze(declared) as ScopeTableDef<Scopes>
}

function normalizeActionScopes(
	action: string,
	actionScopes: readonly unknown[] | undefined,
	localScopes: Readonly<Record<string, ScopeDef<any>>>,
): readonly ScopeDef<any>[] | undefined {
	if (actionScopes === undefined) return undefined
	if (!Array.isArray(actionScopes)) {
		throw new TypeError(`Permission action ${action} scopes must be an array`)
	}
	const deduped: ScopeDef<any>[] = []
	const seen = new Set<ScopeDef<any>>()
	for (let index = 0; index < actionScopes.length; index++) {
		const item = actionScopes[index]
		let definition: ScopeDef<any>
		if (typeof item === 'string') {
			if (!Object.hasOwn(localScopes, item)) {
				throw new TypeError(
					`Unknown local scope "${item}" referenced by permission action ${action}`,
				)
			}
			definition = localScopes[item]!
		} else {
			if (!item || typeof item !== 'object') {
				throw new TypeError('Expected a scope from definePerm.plugin or definePerm.rootScope')
			}
			definitionCodec(item)
			definition = item as ScopeDef<any>
		}
		if (seen.has(definition)) continue
		seen.add(definition)
		deduped.push(definition)
	}
	return deduped.length > 0 ? Object.freeze(deduped) : undefined
}

function buildActionTable<Actions extends string | number>(
	resolveOwner: () => ResolvedOwner,
	table: PluginActionTableInput<Actions>,
	localScopes: Readonly<Record<string, ScopeDef<any>>>,
): ActionTableDef<Actions> {
	requireRecord(table, 'Permission action table')
	const declared: Record<string, ActionDef> = Object.create(null)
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
		const actionDef = Object.freeze(raw) as unknown as ActionDef
		actionDefs.set(actionDef, { owner: resolveOwner, action })
		declared[action] = actionDef
	}
	return Object.freeze(declared) as ActionTableDef<Actions>
}

function buildPattern(resolveOwner: () => ResolvedOwner, value: string): ActionPatternDef {
	if (!isActionPattern(value)) {
		throw new TypeError(`Invalid permission action pattern: ${String(value)}`)
	}
	const raw: Record<string, unknown> = { pattern: value }
	Object.defineProperty(raw, 'definition', {
		enumerable: true,
		get: () => resolveOwner().definition,
	})
	const def = Object.freeze(raw) as unknown as ActionPatternDef
	actionPatternDefs.set(def, { owner: resolveOwner, pattern: value })
	return def
}

/** Define a Host-root global scope (not owned by any Plugin). */
export function rootScope<const Key extends string, Type extends ScopeType>(
	key: Key,
	type: Type,
	options?: ScopeOptions,
): ScopeDef<ScopeValueFor<Type>, Key> {
	if (options !== undefined) requireFields(options, scopeOptionFields, 'Permission scope options')
	return buildScopeDef(undefined, key, type, options)
}

/** Define a Plugin's scopes, actions, and action patterns in a single owner-bound declaration. */
export function plugin<
	const Scopes extends ScopeTypes = Record<never, never>,
	const Actions extends string | number = never,
>(
	owner: PluginOwnerTarget,
	spec: {
		readonly scopes?: ScopeTableInput<Scopes>
		readonly actions?: PluginActionTableInput<Actions, NoInfer<PermissionName<keyof Scopes>>>
	},
): PluginPermissionDeclaration<Scopes, Actions> {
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
	const patternFn = (value: string): ActionPatternDef => buildPattern(resolveOwner, value)
	const all = patternFn('*')
	const declaration = Object.freeze({
		scopes: declaredScopes,
		actions: declaredActions,
		pattern: patternFn,
		all,
	}) as unknown as PluginPermissionDeclaration<Scopes, Actions>
	pluginDeclarations.set(declaration, { owner: resolveOwner })
	return declaration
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
