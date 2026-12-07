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
	actionDeclarations,
	actionDefs,
	actionPatternDefs,
	createOwnerResolver,
	definitionCodec,
	isActionName,
	isActionPattern,
	isScopeName,
	pluginDeclarations,
	scopeDefinitions,
	scopeTableDeclarations,
	type ActionDef,
	type ActionDescription,
	type ActionInput,
	type ActionPatternDef,
	type ActionTableDef,
	type ActionTableInput,
	type ActionTableShape,
	type PluginActionInput,
	type PluginOwnerTarget,
	type PluginPermissionDeclaration,
	type ResolvedOwner,
	type ScopeDef,
	type ScopeOptions,
	type ScopeTableDef,
	type ScopeTableInput,
	type SubjectDefinition,
} from './definition.ts'
import { createSelector, MAX_SCOPE_VALUES } from './selector.ts'
import type { Perm } from './token.ts'

export type {
	ActionDef,
	ActionDescription,
	ActionInput,
	ActionPatternDef,
	ActionTableDef,
	ActionTableInput,
	ActionTableShape,
	PluginActionInput,
	PluginOwnerTarget,
	PluginPermissionDeclaration,
	ScopeDef,
	ScopeOptions,
	ScopeTableDef,
	ScopeTableInput,
	SubjectDefinition,
} from './definition.ts'

const actionFields = ['action', 'description', 'defaultEffect', 'scopes'] as const
const scopeOptionFields = ['label', 'description'] as const
const scopeTableEntryFields = ['key', 'type', 'label', 'description'] as const
const pluginSpecFields = ['scopes', 'actions'] as const

function requireDescriptionValue(value: unknown, kind: string, target: string): ActionDescription {
	if (typeof value !== 'function' && !isWellFormedText(value)) {
		throw new TypeError(`${target} requires a non-empty, well-formed ${kind}`)
	}
	return value as ActionDescription
}

function buildScopeDef<const Key extends string, Type extends ScopeType>(
	resolveOwner: (() => ResolvedOwner) | undefined,
	key: Key,
	type: Type,
	label: ActionDescription | undefined,
	description: ActionDescription | undefined,
): ScopeDef<ScopeValueFor<Type>, Key> {
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	const codec = scopeCodec(type)
	const raw: Record<string, unknown> = { key, type }
	if (label !== undefined) raw.label = label
	if (description !== undefined) raw.description = description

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
		Object.freeze([def, codec.normalize(value)] as unknown as Perm.ScopeEntry)

	if (resolveOwner) {
		Object.defineProperties(raw, {
			definition: {
				enumerable: true,
				get: () => resolveOwner().definition,
			},
			scopeId: {
				enumerable: true,
				get: () => `${resolveOwner().definitionKey}#${key}`,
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

	def = Object.freeze(raw) as unknown as ScopeDef<ScopeValueFor<Type>, Key>
	scopeDefinitions.set(def, { codec, owner: resolveOwner })
	return def
}

function readScopeOptions(
	key: string,
	options: ScopeOptions | undefined,
): { label?: ActionDescription; description?: ActionDescription } {
	let label: ActionDescription | undefined
	let description: ActionDescription | undefined
	if (options !== undefined) {
		requireFields(options, scopeOptionFields, `permission scope ${key} options`)
		if (options.label !== undefined) {
			label = requireDescriptionValue(options.label, 'label', `Permission scope ${key}`)
		}
		if (options.description !== undefined) {
			description = requireDescriptionValue(
				options.description,
				'description',
				`Permission scope ${key}`,
			)
		}
	}
	return { label, description }
}

function buildScopeTable<const Table extends ScopeTableInput>(
	resolveOwner: () => ResolvedOwner,
	table: Table,
): ScopeTableDef<Table> {
	requireRecord(table, 'Permission scope table')
	const declared: Record<string, ScopeDef<any>> = Object.create(null)
	const keys = new Set<string>()
	for (const member of Reflect.ownKeys(table)) {
		if (typeof member !== 'string') throw new TypeError('Permission scope member must be a string')
		const entry = table[member]!
		requireFields(entry, scopeTableEntryFields, `permission scope ${member}`)
		const { key, type, label: rawLabel, description: rawDescription } = entry
		if (!isScopeName(key)) {
			throw new TypeError(`Invalid permission scope key in ${member}`)
		}
		if (keys.has(key)) throw new TypeError(`Duplicate permission scope key: ${key}`)
		const label =
			rawLabel !== undefined
				? requireDescriptionValue(rawLabel, 'label', `Permission scope ${key}`)
				: undefined
		const description =
			rawDescription !== undefined
				? requireDescriptionValue(rawDescription, 'description', `Permission scope ${key}`)
				: undefined
		keys.add(key)
		declared[member] = buildScopeDef(resolveOwner, key, type, label, description)
	}
	scopeTableDeclarations.set(declared, { owner: resolveOwner })
	return Object.freeze(declared) as ScopeTableDef<Table>
}

function normalizeActionScopes(
	action: string,
	actionScopes: readonly unknown[] | undefined,
	localScopes?: Record<string, ScopeDef<any>>,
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
			if (!localScopes || !Object.hasOwn(localScopes, item)) {
				throw new TypeError(
					`Unknown local scope "${item}" referenced by permission action ${action}`,
				)
			}
			definition = localScopes[item]!
		} else {
			if (!item || typeof item !== 'object') {
				throw new TypeError(
					'Expected a scope declaration from definePerm.scope or definePerm.rootScope',
				)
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

function buildActionTable<const Table extends ActionTableShape>(
	resolveOwner: () => ResolvedOwner,
	table: Table,
	localScopes?: Record<string, ScopeDef<any>>,
): ActionTableDef<Table> {
	requireRecord(table, 'Permission action table')
	const declared: Record<string, ActionDef> = Object.create(null)
	const names = new Set<string>()
	for (const member of Reflect.ownKeys(table)) {
		if (typeof member !== 'string') throw new TypeError('Permission action member must be a string')
		const entry = table[member] as unknown as ActionInput & { scopes?: readonly unknown[] }
		requireFields(entry, actionFields, `permission action ${member}`)
		const { action, description, defaultEffect, scopes: actionScopes } = entry
		if (!isActionName(action)) {
			throw new TypeError(`Invalid permission action in ${member}`)
		}
		if (names.has(action)) throw new TypeError(`Duplicate permission action: ${action}`)
		if (defaultEffect !== 'allow' && defaultEffect !== 'deny') {
			throw new TypeError(`Permission action ${action} requires defaultEffect: allow or deny`)
		}
		requireDescriptionValue(description, 'description', `Permission action ${action}`)
		const normalizedScopes = normalizeActionScopes(action, actionScopes, localScopes)
		names.add(action)
		const raw: Record<string, unknown> = normalizedScopes
			? { action, description, defaultEffect, scopes: normalizedScopes }
			: { action, description, defaultEffect }
		Object.defineProperty(raw, 'definition', {
			enumerable: true,
			get: () => resolveOwner().definition,
		})
		const actionDef = Object.freeze(raw) as unknown as ActionDef
		actionDefs.set(actionDef, { owner: resolveOwner, action })
		declared[member] = actionDef
	}
	actionDeclarations.set(declared, { owner: resolveOwner })
	return Object.freeze(declared) as ActionTableDef<Table>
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
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	const { label, description } = readScopeOptions(key, options)
	return buildScopeDef(undefined, key, type, label, description)
}

/** Define a single Plugin-owned scope. Registration is separate and belongs to a running Host. */
export function scope<const Key extends string, Type extends ScopeType>(
	owner: PluginOwnerTarget,
	key: Key,
	type: Type,
	options?: ScopeOptions,
): ScopeDef<ScopeValueFor<Type>, Key> {
	const resolveOwner = createOwnerResolver(owner)
	if (!isScopeName(key)) {
		throw new TypeError(`Invalid permission scope key: ${String(key)}`)
	}
	const { label, description } = readScopeOptions(key, options)
	return buildScopeDef(resolveOwner, key, type, label, description)
}

/** Define a table of Plugin-owned scopes. */
export function scopes<const Table extends ScopeTableInput>(
	owner: PluginOwnerTarget,
	table: Table,
): ScopeTableDef<Table> {
	const resolveOwner = createOwnerResolver(owner)
	return buildScopeTable(resolveOwner, table)
}

/** Define a Plugin's actions bound to its definition owner. Registration is separate and belongs to a running Host. */
export function actions<const Table extends ActionTableInput>(
	owner: PluginOwnerTarget,
	table: Table,
): ActionTableDef<Table> {
	const resolveOwner = createOwnerResolver(owner)
	return buildActionTable(resolveOwner, table)
}

/** Define a Plugin-owned action pattern (exact action, prefix wildcard, or '*'). */
export function pattern(owner: PluginOwnerTarget, value: string): ActionPatternDef {
	const resolveOwner = createOwnerResolver(owner)
	return buildPattern(resolveOwner, value)
}

/** Define a Plugin's scopes, actions, and action patterns in a single owner-bound declaration. */
export function plugin<
	const Scopes extends ScopeTableInput = Record<never, never>,
	const Actions extends Readonly<
		Record<string, PluginActionInput<NoInfer<keyof Scopes & string>>>
	> = Record<never, never>,
>(
	owner: PluginOwnerTarget,
	spec: {
		readonly scopes?: Scopes
		readonly actions?: Actions
	},
): PluginPermissionDeclaration<Scopes, Actions> {
	const resolveOwner = createOwnerResolver(owner)
	requireFields(spec, pluginSpecFields, 'Plugin permission declaration')
	const declaredScopes =
		spec.scopes !== undefined
			? buildScopeTable(resolveOwner, spec.scopes)
			: buildScopeTable(resolveOwner, Object.create(null) as Scopes)
	const declaredActions =
		spec.actions !== undefined
			? buildActionTable(
					resolveOwner,
					spec.actions,
					declaredScopes as unknown as Record<string, ScopeDef<any>>,
				)
			: buildActionTable(resolveOwner, Object.create(null) as Actions)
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
