import {
	BasePlugin,
	Plugin,
	PluginConfigs,
	PluginPart,
	secret,
	type CompositeConfigSchema,
	type ConfigHandle,
	type ConfigPath,
	type ConfigSnapshot,
	type PluginOwnConfigResult,
} from '@pluxel/core'
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { expectTypeOf } from 'vitest'
import * as v from 'valibot'

type Settings = { endpoint: string; retry: { delays: number[] }; pair: [string, number] }
const SettingsSchema: StandardSchemaV1<unknown, Settings> = {
	'~standard': {
		version: 1,
		vendor: 'pluxel:test',
		validate: () => ({ value: { endpoint: 'local', retry: { delays: [10] }, pair: ['a', 1] } }),
	},
}

@Plugin()
class Configured extends BasePlugin {
	readonly config = this.configs.use(SettingsSchema)

	protected override init() {
		this.configs.onUpdate(this.config, ({ applied, desired }) => {
			expectTypeOf(applied).toEqualTypeOf<ConfigSnapshot<Settings>>()
			expectTypeOf(desired).toEqualTypeOf<ConfigSnapshot<Settings>>()
		})
	}
}

expectTypeOf<Configured['config']>().toEqualTypeOf<ConfigHandle<typeof SettingsSchema>>()
expectTypeOf<Configured['config']>().toExtend<ConfigSnapshot<Settings>>()
const assertConsumer = (plugin: Configured) => {
	// @ts-expect-error Config fields are frozen snapshots, not mutable runtime state.
	plugin.config.endpoint = 'other'
	// @ts-expect-error Nested arrays are frozen too.
	plugin.config.retry.delays.push(20)
	// @ts-expect-error Tuples retain their positions without permitting writes.
	plugin.config.pair[1] = 2
	const mutableDelays: number[] = [...plugin.config.retry.delays]
	mutableDelays[0] = 20
}
void assertConsumer

const schema = v.object({
	count: v.pipe(v.string(), v.transform(Number)),
	bots: v.record(v.string(), v.object({ token: v.optional(secret(v.string())) })),
	credentials: secret(v.object({ id: v.string(), key: v.string() })),
	list: v.array(v.string()),
	pair: v.tuple([v.string(), v.number()]),
	date: v.date(),
	map: v.map(v.string(), v.string()),
	set: v.set(v.string()),
	bytes: v.instance(Uint8Array),
	blob: v.blob(),
	open: v.unknown(),
})

@Plugin()
class Inline extends BasePlugin {
	readonly config = this.configs.use(
		v.object({ count: v.pipe(v.string(), v.transform(Number)), nested: schema }),
	)

	protected override init() {
		this.configs.onUpdate(this.config, ({ applied, desired }) => {
			expectTypeOf(applied.count).toEqualTypeOf<number>()
			expectTypeOf(desired).toEqualTypeOf<
				Readonly<{ count: number; nested: ConfigSnapshot<v.InferOutput<typeof schema>> }>
			>()
			// @ts-expect-error Update snapshots do not carry the schema.
			desired[CONFIG_SCHEMA]
		})
	}

	write() {
		const revision = { expectedManagedRevision: 'revision' }
		const baseline = this.configs.get(this.config)
		expectTypeOf<Awaited<typeof baseline>>().toEqualTypeOf<
			PluginOwnConfigResult<{ count: number; nested: v.InferOutput<typeof schema> }>
		>()
		this.configs.patch(
			this.config,
			{ set: { count: '2', nested: { credentials: { id: 'id', key: 'fixture' } } } },
			revision,
		)
		this.configs.reset(this.config, {
			...revision,
			paths: [['count'], ['nested', 'bots', 'support', 'token']],
		})
		// @ts-expect-error Writes require the schema input, even when the declaration is inline.
		this.configs.patch(this.config, { set: { count: 2 } }, revision)
		// @ts-expect-error Unknown keys remain excess properties.
		this.configs.patch(this.config, { set: { typo: '2' } }, revision)
		// @ts-expect-error An atomic credential is written in full.
		this.configs.patch(this.config, { set: { nested: { credentials: { id: 'id' } } } }, revision)
		// @ts-expect-error An atomic credential cannot be partially removed.
		this.configs.patch(this.config, { remove: [['nested', 'credentials', 'id']] }, revision)
		// @ts-expect-error An array element cannot be reset.
		this.configs.reset(this.config, { ...revision, paths: [['nested', 'list', '0']] })
	}
}
void Inline

const configs = new PluginConfigs()
const revision = { expectedManagedRevision: 'revision' }
const path = ['bots', 'support', 'token'] as const satisfies ConfigPath<typeof schema>
// @ts-expect-error The keys within an open record's values remain checked.
const typoPath: ConfigPath<typeof schema> = ['bots', 'support', 'typo']
void typoPath
configs.patch(schema, { set: { count: '2' }, remove: [path, ['credentials']] }, revision)
configs.reset(schema, { ...revision, paths: [['open', 'arbitrary', 'key'], ['list']] })
// @ts-expect-error A named schema cannot fall back to untyped reset paths.
configs.reset(schema, { ...revision, paths: [['bots', 'support', 'typo']] })
// @ts-expect-error A named schema cannot fall back to an untyped patch.
configs.patch(schema, { set: { count: 2 } }, revision)

declare const erased: Readonly<{ count: number }>
configs.patch(erased, { set: { dynamic: true }, remove: [['arbitrary']] }, revision)
configs.reset(erased, { ...revision, paths: [['arbitrary']] })
expectTypeOf(configs.get(erased)).toEqualTypeOf<Promise<PluginOwnConfigResult<{ count: number }>>>()
configs.onUpdate(erased, ({ desired }) => {
	expectTypeOf(desired.count).toEqualTypeOf<number>()
})

const stopAtAtomic = [
	['pair'],
	['date'],
	['map'],
	['set'],
	['bytes'],
	['blob'],
] as const satisfies readonly ConfigPath<typeof schema>[]
void stopAtAtomic
// @ts-expect-error Tuples have no config subpaths.
const tuplePath: ConfigPath<typeof schema> = ['pair', '0']
// @ts-expect-error Built-in objects have no config subpaths.
const datePath: ConfigPath<typeof schema> = ['date', 'getTime']
// @ts-expect-error Paths have at least one key.
const emptyPath: ConfigPath<typeof schema> = []
void [tuplePath, datePath, emptyPath]

type Branch = { child: Branch }
const recursive: v.GenericSchema<Branch> = v.object({ child: v.lazy(() => recursive) })
configs.use(recursive)
const deep = [
	'child',
	'child',
	'child',
	'child',
	'child',
	'child',
	'open',
] as const satisfies ConfigPath<typeof recursive>
void deep

const token = secret(v.string())
configs.use(v.object({ token: v.optional(token), other: secret(v.optional(v.string())) }))
configs.use(v.object({ token: v.record(v.string(), v.optional(token)) }))
secret(v.null())
secret(v.pipe(v.optional(v.string()), v.description('Token')))
// @ts-expect-error The root must be an object schema.
configs.use(v.string())
// @ts-expect-error A Date is atomic, even at the root.
configs.use(v.date())
// @ts-expect-error Arrays are not config roots.
configs.use(v.array(v.object({})))
// @ts-expect-error A secret cannot wrap the root.
configs.use(secret(v.object({})))
// @ts-expect-error A secret cannot be an array item.
configs.use(v.object({ items: v.array(token) }))
// @ts-expect-error A secret cannot be below an array item, including in a union branch.
configs.use(v.object({ items: v.array(v.union([v.string(), v.object({ token })])) }))
// @ts-expect-error A secret cannot be wrapped in a tuple item.
configs.use(v.object({ items: v.tuple([v.optional(token)]) }))
// @ts-expect-error An atomic credential cannot contain another credential.
secret(token)
// @ts-expect-error Credentials nested in records remain branded in the input.
secret(v.record(v.string(), v.object({ token })))
// @ts-expect-error A credential cannot have a default.
secret(v.optional(v.string(), 'fixture'))
// @ts-expect-error A credential cannot have a fallback.
secret(v.fallback(v.string(), 'fixture'))
const nullDefault = v.nullable<v.StringSchema<undefined>, null>(v.string(), null)
// @ts-expect-error null is an explicit default.
secret(nullDefault)
// @ts-expect-error A pipe preserves the default on the wrapped schema.
secret(v.pipe(v.optional(v.string(), 'fixture'), v.description('Token')))

class Child extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: typeof schema
}
class Container extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: CompositeConfigSchema<never, { inner: typeof Child }>
}
declare const composite: CompositeConfigSchema<typeof schema, { part: typeof Container }>
// @ts-expect-error An Owner key cannot also name a Part.
declare const conflict: CompositeConfigSchema<typeof schema, { count: typeof Child }>
const scalar = v.string()
// @ts-expect-error A composite owner must also be an object schema.
declare const invalidOwner: CompositeConfigSchema<typeof scalar, { part: typeof Child }>
void [composite, conflict, invalidOwner]
