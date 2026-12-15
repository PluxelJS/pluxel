import type { StandardSchemaV1 } from '@standard-schema/spec'

export const CONFIG_SCHEMA: unique symbol = Symbol('@pluxel/core/CONFIG_SCHEMA')

// Shared with schema consumers that do not depend on the Core runtime.
const SECRET_SCHEMA = Symbol.for('@pluxel/core/secret')
declare const SECRET_INPUT: unique symbol
declare const CONFIG_SCHEMA_ERROR: unique symbol
declare const COMPOSITE_CONFIG_SCHEMA: unique symbol

export type SecretInput<T> = T & { readonly [SECRET_INPUT]: T }

type ConfigSchemaError<Message extends string> = { readonly [CONFIG_SCHEMA_ERROR]: Message }

export type IsAny<T> = 0 extends 1 & T ? true : false
// Without strictNullChecks, unknown also extends object types whose fields are all optional.
export type IsUnknown<T> =
	(<U>() => U extends T ? 1 : 2) extends <U>() => U extends unknown ? 1 : 2 ? true : false

export type ConfigAtomicObject =
	| Date
	| ReadonlyMap<unknown, unknown>
	| ReadonlySet<unknown>
	| Uint8Array
	| Blob
	| Function

export type IsSecretInput<T> =
	IsAny<T> extends true
		? false
		: T extends null | undefined
			? false
			: T extends { readonly [SECRET_INPUT]: unknown }
				? true
				: false

type ContainsSecretInput<T, Depth extends 0[] = []> =
	IsAny<T> extends true
		? false
		: T extends unknown
			? IsSecretInput<T> extends true
				? true
				: Depth['length'] extends 10
					? false
					: T extends readonly (infer Item)[]
						? ContainsSecretInput<Item, [...Depth, 0]>
						: T extends ConfigAtomicObject
							? false
							: T extends object
								? { [K in keyof T]-?: ContainsSecretInput<T[K], [...Depth, 0]> }[keyof T]
								: false
			: never

type HasPositionalSecretInput<T, Depth extends 0[] = []> =
	IsAny<T> extends true
		? false
		: Depth['length'] extends 10
			? false
			: T extends readonly (infer Item)[]
				? ContainsSecretInput<Item, [...Depth, 0]>
				: T extends ConfigAtomicObject
					? false
					: T extends object
						? IsSecretInput<T> extends true
							? false
							: { [K in keyof T]-?: HasPositionalSecretInput<T[K], [...Depth, 0]> }[keyof T]
						: false

type IsExplicitValue<Value> =
	IsAny<Value> extends true
		? false
		: [Value] extends [never]
			? false
			: (<T>() => T extends Value ? 1 : 2) extends <T>() => T extends undefined ? 1 : 2
				? false
				: true

type HasExplicitDefaultOrFallback<S, Depth extends 0[] = []> =
	IsAny<S> extends true
		? false
		: Depth['length'] extends 10
			? false
			:
					| (S extends { readonly default: infer Value } ? IsExplicitValue<Value> : false)
					| (S extends { readonly fallback: infer Value } ? IsExplicitValue<Value> : false)
					| (S extends { readonly pipe: readonly [infer Root, ...unknown[]] }
							? HasExplicitDefaultOrFallback<Root, [...Depth, 0]>
							: false)
					| (S extends { readonly wrapped: infer Inner }
							? HasExplicitDefaultOrFallback<Inner, [...Depth, 0]>
							: false)

type SecretSchemaGuard<S extends StandardSchemaV1> =
	true extends ContainsSecretInput<StandardSchemaV1.InferInput<S>>
		? ConfigSchemaError<'secret() cannot contain another secret().'>
		: true extends HasExplicitDefaultOrFallback<S>
			? ConfigSchemaError<'secret() cannot have a non-undefined default or fallback.'>
			: unknown

type IsObjectRoot<T> =
	IsAny<T> extends true
		? true
		: IsUnknown<T> extends true
			? true
			: T extends ConfigAtomicObject | readonly unknown[]
				? false
				: T extends object
					? true
					: false

export type ConfigSchemaGuard<S extends StandardSchemaV1, Input = StandardSchemaV1.InferInput<S>> =
	true extends IsSecretInput<Input>
		? ConfigSchemaError<'secret() is not allowed at the config root.'>
		: false extends IsObjectRoot<Input>
			? ConfigSchemaError<'configs.use() requires a plain object schema.'>
			: true extends HasPositionalSecretInput<Input>
				? ConfigSchemaError<'secret() is not allowed under array or tuple schemas.'>
				: unknown

type ConfigSchemaParts = Readonly<Record<string, ConfigSchemaCarrier>>
type CompositeSchema<Owner, Parts> = Readonly<{
	[COMPOSITE_CONFIG_SCHEMA]: Readonly<{ owner: Owner; parts: Parts }>
}>

export type ConfigSchemaCarrier = Readonly<{
	[CONFIG_SCHEMA]: StandardSchemaV1 | CompositeSchema<StandardSchemaV1, ConfigSchemaParts>
}>

type ConfigKeys<T> = T extends unknown ? Extract<keyof T, string | number> : never

/** Host input for an owner schema and the configured Parts registered under its fields. */
export type CompositeConfigSchema<
	Owner extends StandardSchemaV1,
	Parts extends ConfigSchemaParts &
		([Owner] extends [never] ? unknown : ConfigSchemaGuard<Owner>) & {
			readonly [
				K in ConfigKeys<StandardSchemaV1.InferInput<Owner>> as `${K}`
			]?: ConfigSchemaError<`PluginPart field "${K}" conflicts with an owner config key.`>
		},
> = CompositeSchema<Owner, Parts>

export type SecretSchema<S extends StandardSchemaV1> = Omit<S, '~standard' | '~types'> & {
	readonly '~standard': Omit<S['~standard'], 'types'> & {
		readonly types?: StandardSchemaV1.Types<
			SecretInput<StandardSchemaV1.InferInput<S>>,
			StandardSchemaV1.InferOutput<S>
		>
	}
} & (S extends { readonly '~types'?: infer Types }
		? {
				readonly '~types'?: Omit<NonNullable<Types>, 'input'> & {
					readonly input: SecretInput<StandardSchemaV1.InferInput<S>>
				}
			}
		: unknown)

/** Mark one atomic config input as a credential. Parsing and output remain unchanged. */
export function secret<S extends StandardSchemaV1>(
	inner: S & SecretSchemaGuard<NoInfer<S>>,
): SecretSchema<S> {
	inspectPlacement(inner, { root: true, positional: false, inside: true })
	const mark = (node: StandardSchemaV1) =>
		Object.defineProperty(
			Object.create(Object.getPrototypeOf(node), Object.getOwnPropertyDescriptors(node)),
			SECRET_SCHEMA,
			{ value: true },
		)
	const schema = mark(inner)
	if (inner['~standard'].vendor === 'valibot') {
		// Valibot methods copy the pipeline when they spread the schema. Carry
		// the non-enumerable marker on its input stage as well.
		const pipe = (inner as SchemaNode).pipe
		Object.defineProperty(schema, 'pipe', {
			value: [mark(pipe?.[0] ?? inner), ...(pipe?.slice(1) ?? [])],
			enumerable: true,
			configurable: true,
			writable: true,
		})
	}
	return schema
}

export type HostInputMode = 'declared-first' | 'saved-first' | 'declared-only'

export type HostConfigSecret = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'sealed' | 'code' | 'saved'
	name?: string
	readonly: boolean
}>

type SchemaNode = StandardSchemaV1 & {
	readonly [SECRET_SCHEMA]?: true
	readonly type?: string
	readonly key?: string | SchemaNode
	readonly value?: SchemaNode
	readonly entries?: Readonly<Record<string, SchemaNode>>
	readonly item?: SchemaNode
	readonly items?: readonly SchemaNode[]
	readonly options?: readonly SchemaNode[]
	readonly rest?: SchemaNode
	readonly wrapped?: SchemaNode
	readonly pipe?: readonly SchemaNode[]
	readonly default?: unknown
	readonly fallback?: unknown
	readonly literal?: unknown
}

function pipeRoot(schema: SchemaNode): SchemaNode {
	return schema.pipe?.[0] ?? schema
}

function atomic(schema: SchemaNode): boolean {
	if (schema[SECRET_SCHEMA] === true) return true
	const root = pipeRoot(schema)
	return root !== schema && atomic(root)
}

export function configSchemaIsSecret(schema: StandardSchemaV1): boolean {
	const node: SchemaNode = schema
	return atomic(node) || !!(pipeRoot(node).wrapped && configSchemaIsSecret(pipeRoot(node).wrapped!))
}

function objectValue(input: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!input || typeof input !== 'object') return undefined
	const prototype = Object.getPrototypeOf(input)
	return prototype === Object.prototype || prototype === null
		? (input as Readonly<Record<string, unknown>>)
		: undefined
}

function matchesDiscriminator(option: SchemaNode, key: string, value: unknown): boolean {
	const root = pipeRoot(option)
	if (root.type === 'variant') {
		return (
			root.key !== key || !!root.options?.some((branch) => matchesDiscriminator(branch, key, value))
		)
	}
	const field = root.entries?.[key]
	if (!field) return true
	const discriminator = pipeRoot(field)
	if (discriminator.type === 'literal') return Object.is(value, discriminator.literal)
	if (discriminator.type === 'picklist')
		return !!discriminator.options?.includes(value as SchemaNode)
	return true
}

type SecretSchemaMember = Readonly<{ schema: StandardSchemaV1; path: readonly string[] }>
const members = new WeakMap<StandardSchemaV1, readonly SecretSchemaMember[]>()

export function registerConfigSecretMembers(
	schema: StandardSchemaV1,
	declarations: readonly SecretSchemaMember[],
): void {
	members.set(schema, declarations)
}

function atPath(value: unknown, path: readonly string[]): unknown {
	for (const key of path) value = objectValue(value)?.[key]
	return value
}

export type ConfigSecretNode = Readonly<{
	path: readonly string[]
	schema: StandardSchemaV1
	value: unknown
	present: boolean
}>

/** Visit atomic credential paths under concrete record keys and the applicable variant branches. */
export function visitConfigSecrets(
	schema: StandardSchemaV1,
	input: unknown,
	visit: (node: ConfigSecretNode) => void,
	path: readonly string[] = [],
	allBranches = false,
): void {
	const seen = new Set<string>()
	const active = new Set<SchemaNode>()
	function walk(
		node: SchemaNode,
		value: unknown,
		present: boolean,
		currentPath: readonly string[],
	): void {
		if (atomic(node)) {
			const key = configSecretKey(currentPath)
			if (!seen.has(key)) {
				seen.add(key)
				visit({ path: currentPath, schema: node, value, present })
			}
			return
		}
		const root = pipeRoot(node)
		if (root !== node && root.pipe) return walk(root, value, present, currentPath)
		if (active.has(root)) return
		active.add(root)
		try {
			if (root.wrapped) walk(root.wrapped, value, present, currentPath)
			const record = objectValue(value)
			if (root.entries) {
				for (const [key, child] of Object.entries(root.entries)) {
					const has = record !== undefined && Object.hasOwn(record, key)
					walk(child, has ? record[key] : undefined, has, [...currentPath, key])
				}
			}
			const member = root.type === 'record' ? root.value : root.entries ? root.rest : undefined
			if (member && record) {
				for (const [key, child] of Object.entries(record)) {
					if (!root.entries || !Object.hasOwn(root.entries, key)) {
						walk(member, child, true, [...currentPath, key])
					}
				}
			}
			if (root.type === 'variant' || root.type === 'union' || root.type === 'intersect') {
				const key = root.type === 'variant' && typeof root.key === 'string' ? root.key : undefined
				const options = root.options ?? []
				const selected =
					!allBranches && key !== undefined && record?.[key] !== undefined
						? options.filter((option) => matchesDiscriminator(option, key, record[key]))
						: options
				for (const option of selected.length > 0 ? selected : options)
					walk(option, value, present, currentPath)
			}
		} finally {
			active.delete(root)
		}
	}
	const declarations = members.get(schema)
	if (declarations) {
		for (const member of declarations) {
			const value = atPath(input, member.path)
			walk(member.schema, value, value !== undefined, [...path, ...member.path])
		}
	} else {
		walk(schema, input, input !== undefined, path)
	}
}

export function configSecretKey(path: readonly string[]): string {
	return path.map((part) => '/' + part.replaceAll('~', '~0').replaceAll('/', '~1')).join('')
}

export function configSecretPath(key: string): readonly string[] {
	if (!key.startsWith('/') || /~(?![01])/u.test(key))
		throw new TypeError('Invalid config secret pointer.')
	return key
		.slice(1)
		.split('/')
		.map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
}

type Placement = { root: boolean; positional: boolean; inside: boolean }

function inspectPlacement(
	schema: SchemaNode,
	state: Placement,
	active = new Set<SchemaNode>(),
): boolean {
	const root = pipeRoot(schema)
	if (active.has(root)) return false
	active.add(root)
	try {
		const marked = atomic(schema)
		if (marked) {
			if (state.inside) throw new TypeError('secret() cannot contain another secret().')
			if (state.root) throw new TypeError('secret() is not allowed at the config root.')
			if (state.positional)
				throw new TypeError('secret() is not allowed under array or tuple schemas.')
		}
		const positional =
			state.positional || root.type === 'array' || root.type?.includes('tuple') === true
		const inside = state.inside || marked
		let contains = marked
		const inspect = (child: SchemaNode, atRoot: boolean) => {
			contains = inspectPlacement(child, { root: atRoot, positional, inside }, active) || contains
		}
		for (const child of Object.values(root.entries ?? {})) inspect(child, false)
		for (const child of [root.item, root.value, root.rest, ...(root.items ?? [])]) {
			if (child && typeof child === 'object') inspect(child, false)
		}
		if (root.wrapped) inspect(root.wrapped, state.root)
		if (root.type === 'variant' || root.type === 'union' || root.type === 'intersect') {
			for (const option of root.options ?? []) inspect(option, state.root)
		}
		const defaultValue = schema.default !== undefined ? schema.default : root.default
		const fallback = schema.fallback !== undefined ? schema.fallback : root.fallback
		for (const candidate of [defaultValue, fallback]) {
			if (candidate === undefined) continue
			if (marked || (state.inside && state.root) || (contains && typeof candidate === 'function'))
				throw new TypeError('secret() cannot have a non-undefined default.')
			if (contains)
				visitConfigSecrets(schema, candidate, ({ present, value: secretValue }) => {
					if (present && secretValue !== undefined)
						throw new TypeError('secret() cannot have a non-undefined default.')
				})
		}
		return contains
	} finally {
		active.delete(root)
	}
}

export function assertConfigSecretPlacement(schema: StandardSchemaV1): boolean {
	return inspectPlacement(schema, { root: true, positional: false, inside: false })
}

const placement = new WeakMap<StandardSchemaV1, boolean>()

export function hasConfigSecrets(schema: StandardSchemaV1): boolean {
	const declarations = members.get(schema)
	const cached = placement.get(schema)
	if (cached !== undefined) return cached
	const result = declarations
		? declarations.some((member) => hasConfigSecrets(member.schema))
		: assertConfigSecretPlacement(schema)
	placement.set(schema, result)
	return result
}
