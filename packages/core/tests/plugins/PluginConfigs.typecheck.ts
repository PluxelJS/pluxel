import {
	BasePlugin,
	Plugin,
	PluginPart,
	secret,
	type ConfigControl,
	type ConfigHandle,
	type ConfigPath,
	type ConfigSnapshot,
	type PluginConstructor,
	type PluginInit,
	type PluginOwnConfigResult,
} from '@pluxel/core'
import type {
	IsForkablePlugin,
	PluginSpecConfigInput,
	PluginSpecConfigOutput,
} from '@pluxel/core/internal'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { expectTypeOf } from 'vitest'
import * as v from 'valibot'

type Settings = { endpoint: string; retry: { delays: number[] }; pair: [string, number] }
const SettingsSchema = v.object({
	endpoint: v.string(),
	retry: v.object({ delays: v.array(v.number()) }),
	pair: v.tuple([v.string(), v.number()]),
})

const ForeignSchema: StandardSchemaV1<{ endpoint: string }, { endpoint: string }> = {
	'~standard': {
		version: 1,
		vendor: 'foreign',
		validate: () => ({ value: { endpoint: 'local' } }),
	},
}

@Plugin()
class Configured extends BasePlugin {
	declare static readonly $spec: typeof SettingsSchema
	readonly config = this.$use.config(SettingsSchema)
	private control?: ConfigControl<typeof SettingsSchema>

	protected override init(setup: PluginInit) {
		this.control = setup.configControl(this.config)
		void this.control
		setup.onConfigUpdate(this.config, ({ applied, desired, signal }) => {
			expectTypeOf(applied).toEqualTypeOf<ConfigSnapshot<Settings>>()
			expectTypeOf(desired).toEqualTypeOf<ConfigSnapshot<Settings>>()
			expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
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

const InlineConfig = v.object({ count: v.pipe(v.string(), v.transform(Number)), nested: schema })

@Plugin()
class Inline extends BasePlugin {
	declare static readonly $spec: typeof InlineConfig
	readonly config = this.$use.config(InlineConfig)
	private control?: ConfigControl<typeof InlineConfig>

	protected override init(setup: PluginInit) {
		setup.onConfigUpdate(this.config, ({ applied, desired }) => {
			expectTypeOf(applied.count).toEqualTypeOf<number>()
			expectTypeOf(desired).toEqualTypeOf<
				Readonly<{ count: number; nested: ConfigSnapshot<v.InferOutput<typeof schema>> }>
			>()
		})
		this.control = setup.configControl(this.config)

		// @ts-expect-error Plain unmarked objects are rejected by setup.onConfigUpdate().
		setup.onConfigUpdate({ count: 1 }, () => {})
		// @ts-expect-error Plain unmarked objects are rejected by setup.configControl().
		setup.configControl({ count: 1 })
	}

	write() {
		const control = this.control!
		const revision = { expectedManagedRevision: 'revision' }
		const baseline = control.get()
		expectTypeOf<Awaited<typeof baseline>>().toEqualTypeOf<
			PluginOwnConfigResult<{ count: number; nested: v.InferOutput<typeof schema> }>
		>()
		control.patch(
			{ set: { count: '2', nested: { credentials: { id: 'id', key: 'fixture' } } } },
			revision,
		)
		control.reset({
			...revision,
			paths: [['count'], ['nested', 'bots', 'support', 'token']],
		})
		// @ts-expect-error Writes require the schema input, even when the declaration is inline.
		control.patch({ set: { count: 2 } }, revision)
		// @ts-expect-error Unknown keys remain excess properties.
		control.patch({ set: { typo: '2' } }, revision)
		// @ts-expect-error An atomic credential is written in full.
		control.patch({ set: { nested: { credentials: { id: 'id' } } } }, revision)
		// @ts-expect-error An atomic credential cannot be partially removed.
		control.patch({ remove: [['nested', 'credentials', 'id']] }, revision)
		// @ts-expect-error An array element cannot be reset.
		control.reset({ ...revision, paths: [['nested', 'list', '0']] })
	}
}
void Inline

declare const init: PluginInit
const namedControl = init.configControl(schema)
const revision = { expectedManagedRevision: 'revision' }
const path = ['bots', 'support', 'token'] as const satisfies ConfigPath<typeof schema>
// @ts-expect-error The keys within an open record's values remain checked.
const typoPath: ConfigPath<typeof schema> = ['bots', 'support', 'typo']
void typoPath
namedControl.patch({ set: { count: '2' }, remove: [path, ['credentials']] }, revision)
namedControl.reset({ ...revision, paths: [['open', 'arbitrary', 'key'], ['list']] })
// @ts-expect-error A named schema cannot fall back to untyped reset paths.
namedControl.reset({ ...revision, paths: [['bots', 'support', 'typo']] })
// @ts-expect-error A named schema cannot fall back to an untyped patch.
namedControl.patch({ set: { count: 2 } }, revision)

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
secret(v.null())
secret(v.pipe(v.optional(v.string()), v.description('Token')))

@Plugin()
class SchemaGuards extends BasePlugin {
	readonly rec = this.$use.config(recursive)
	readonly valid1 = this.$use.config(
		v.object({ token: v.optional(token), other: secret(v.optional(v.string())) }),
	)
	readonly valid2 = this.$use.config(v.object({ token: v.record(v.string(), v.optional(token)) }))
	// @ts-expect-error The root must be an object schema.
	readonly badString = this.$use.config(v.string())
	// @ts-expect-error A Date is atomic, even at the root.
	readonly badDate = this.$use.config(v.date())
	// @ts-expect-error Arrays are not config roots.
	readonly badArray = this.$use.config(v.array(v.object({})))
	// @ts-expect-error A secret cannot wrap the root.
	readonly badRootSecret = this.$use.config(secret(v.object({})))
	// @ts-expect-error A secret cannot be an array item.
	readonly badArraySecret = this.$use.config(v.object({ items: v.array(token) }))
	readonly badUnionSecret = this.$use.config(
		// @ts-expect-error A secret cannot be below an array item, including in a union branch.
		v.object({ items: v.array(v.union([v.string(), v.object({ token })])) }),
	)
	// @ts-expect-error A secret cannot be wrapped in a tuple item.
	readonly badTupleSecret = this.$use.config(v.object({ items: v.tuple([v.optional(token)]) }))
}
void SchemaGuards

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

// Pure type-only `declare static readonly $spec` validation on @Plugin() and shorthand/composite inference.
const ChildConfig = v.object({ enabled: v.boolean() })
const CompositeRootConfig = v.object({ title: v.string() })
class PlainPart extends PluginPart {}
class Child extends PluginPart {
	declare static readonly $spec: typeof ChildConfig
}
class Container extends PluginPart {
	declare static readonly $spec: { readonly parts: { readonly inner: typeof Child } }
}

@Plugin()
class ShorthandOwner extends BasePlugin {
	declare static readonly $spec: typeof CompositeRootConfig
}
expectTypeOf<PluginSpecConfigInput<typeof ShorthandOwner>>().toEqualTypeOf<{ title: string }>()
expectTypeOf<PluginSpecConfigOutput<typeof ShorthandOwner>>().toEqualTypeOf<{ title: string }>()
expectTypeOf<IsForkablePlugin<typeof ShorthandOwner>>().toEqualTypeOf<false>()

@Plugin()
class CompositeOwner extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof CompositeRootConfig
		readonly parts: { readonly part: typeof Container; readonly plain: typeof PlainPart }
	}
}
expectTypeOf<PluginSpecConfigInput<typeof CompositeOwner>>().toEqualTypeOf<
	{ title: string } & { readonly part?: { readonly inner?: { enabled: boolean } } }
>()
expectTypeOf<PluginSpecConfigOutput<typeof CompositeOwner>>().toEqualTypeOf<
	{ title: string } & { readonly part: { readonly inner: { enabled: boolean } } }
>()
expectTypeOf<IsForkablePlugin<typeof CompositeOwner>>().toEqualTypeOf<false>()

@Plugin()
class PartsOnlyOwner extends BasePlugin {
	declare static readonly $spec: { readonly parts: { readonly part: typeof Container } }
}
expectTypeOf<PluginSpecConfigInput<typeof PartsOnlyOwner>>().toEqualTypeOf<{
	readonly part?: { readonly inner?: { enabled: boolean } }
}>()
expectTypeOf<PluginSpecConfigOutput<typeof PartsOnlyOwner>>().toEqualTypeOf<{
	readonly part: { readonly inner: { enabled: boolean } }
}>()

@Plugin()
class EmptyPlugin extends BasePlugin {}
expectTypeOf<PluginSpecConfigInput<typeof EmptyPlugin>>().toEqualTypeOf<never>()
expectTypeOf<PluginSpecConfigOutput<typeof EmptyPlugin>>().toEqualTypeOf<never>()
expectTypeOf<IsForkablePlugin<typeof EmptyPlugin>>().toEqualTypeOf<false>()

declare const Unannotated: PluginConstructor
expectTypeOf<PluginSpecConfigInput<typeof Unannotated>>().toEqualTypeOf<Record<string, unknown>>()
expectTypeOf<PluginSpecConfigOutput<typeof Unannotated>>().toEqualTypeOf<Record<string, unknown>>()
expectTypeOf<IsForkablePlugin<typeof Unannotated>>().toEqualTypeOf<boolean>()

// @ts-expect-error An owner config key cannot collide with a Part field name in $spec.
@Plugin()
class ConflictingOwner extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof schema
		readonly parts: { readonly count: typeof Child }
	}
}

const scalar = v.string()
// @ts-expect-error A primitive schema shorthand in $spec is rejected by @Plugin().
@Plugin()
class PrimitiveSpecShorthandOwner extends BasePlugin {
	declare static readonly $spec: typeof scalar
}

// @ts-expect-error A primitive schema in $spec.config is rejected by @Plugin().
@Plugin()
class PrimitiveSpecOwner extends BasePlugin {
	declare static readonly $spec: { readonly config: typeof scalar }
}

const positionalSecretSchema = v.object({ items: v.array(token) })
// @ts-expect-error Positional secret() inside $spec shorthand is rejected by @Plugin().
@Plugin()
class PositionalSecretSpecShorthandOwner extends BasePlugin {
	declare static readonly $spec: typeof positionalSecretSchema
}

// @ts-expect-error Positional secret() inside $spec.config is rejected by @Plugin().
@Plugin()
class PositionalSecretSpecOwner extends BasePlugin {
	declare static readonly $spec: { readonly config: typeof positionalSecretSchema }
}

// @ts-expect-error Mutable `static forkable = true` widens to boolean and is rejected by @Plugin().
@Plugin()
class MutableForkableOwner extends BasePlugin {
	static forkable = true
}

// @ts-expect-error Non-Valibot Standard Schema is rejected by secret().
secret(ForeignSchema)

// @ts-expect-error Non-Valibot Standard Schema is rejected in $spec and this.$use.config().
@Plugin()
class ForeignConfigOwner extends BasePlugin {
	declare static readonly $spec: typeof ForeignSchema
	// @ts-expect-error Non-Valibot Standard Schema is rejected by this.$use.config().
	readonly config = this.$use.config(ForeignSchema)
}

void [
	ShorthandOwner,
	PartsOnlyOwner,
	ConflictingOwner,
	PrimitiveSpecShorthandOwner,
	PrimitiveSpecOwner,
	PositionalSecretSpecShorthandOwner,
	PositionalSecretSpecOwner,
	MutableForkableOwner,
	ForeignConfigOwner,
]
