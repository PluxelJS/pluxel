import {
	BasePlugin,
	PluginPart,
	definePluginRef,
	secret,
	type PluginConstructor,
	type PluginDefaultNodeAddress,
	type PluginFork,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	createHost,
	defineHostApplication,
	startHost,
	type HostApplicationFactory,
	type PluginHost,
} from '@pluxel/host'
import {
	defineApplication as definePortableApplication,
	plugin as portablePlugin,
	type PortableApplicationFactory,
} from '@pluxel/host/application'
import { createWorkerHost, plugin as workerPlugin } from '@pluxel/host/cloudflare'
import {
	createEmbeddedHost,
	plugin as embeddedPlugin,
	startEmbeddedHost,
} from '@pluxel/host/embedded'
import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import {
	fromEnv,
	fromFile,
	inlineSecret,
	plugin,
	type EnvOptions,
	type EnvValueRef,
	type FileOptions,
	type FileValueRef,
	type HostPluginDeclaration,
	type SecretValueRef,
} from '@pluxel/host/bindings'

const schema = v.object({
	enabled: v.optional(v.boolean(), false),
	nested: v.object({ count: v.number() }),
	list: v.array(v.number()),
	bytes: v.instance(Uint8Array),
	optionalBytes: v.optional(v.instance(Uint8Array)),
	nullValue: v.null(),
	undefinedValue: v.undefined(),
	open: v.unknown(),
	bots: v.record(v.string(), v.object({ token: v.optional(secret(v.string())) })),
	credentials: secret(v.object({ id: v.string(), key: v.string() })),
	credentialBytes: secret(v.instance(Uint8Array)),
	optionalCredentialBytes: v.optional(secret(v.instance(Uint8Array))),
	backend: v.variant('type', [
		v.object({ type: v.literal('local'), path: v.string() }),
		v.object({ type: v.literal('remote'), password: secret(v.string()) }),
	]),
})
class Worker extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof schema
}
class NonForkableWorker extends BasePlugin {
	declare static readonly $spec: typeof schema
}

defineHostApplication(() => ({
	policy: { defaultAutoStart: true },
	plugins: [
		Worker,
		Worker.fork('west'),
		plugin(Worker, {
			config: [
				fromFile('config.json'),
				{
					enabled: fromEnv('ENABLED'),
					nested: { count: 2 },
					bots: { support: { token: inlineSecret('fixture') } },
					credentials: inlineSecret({ id: 'id', key: 'key' }),
					backend: { type: 'remote', password: fromFile('password') },
				},
			],
		}),
		plugin(Worker.fork('europe'), {
			config: { bots: { ops: { token: fromEnv('BOT') } } },
		}),
		plugin(Worker.fork('staged'), {
			deploy: false,
			autoStart: false,
			config: { nested: { count: 1 } },
		}),
	],
}))

// @ts-expect-error Unknown config field.
plugin(Worker, { config: { typo: 1 } })
// @ts-expect-error Literal credential.
plugin(Worker, { config: { bots: { support: { token: 'literal' } } } })
// @ts-expect-error Forks enforce the same contract.
plugin(Worker.fork('europe'), { config: { credentials: { id: 'id', key: 'key' } } })
// @ts-expect-error Non-forkable plugins cannot call .fork().
NonForkableWorker.fork('europe')
// @ts-expect-error Nested forks option was removed.
plugin(Worker, { forks: { europe: {} } })
// @ts-expect-error deploy is only valid on fork targets.
plugin(Worker, { deploy: false })
// @ts-expect-error deploy: false cannot enable autoStart.
plugin(Worker.fork('europe'), { deploy: false, autoStart: true })
// @ts-expect-error deploy: false cannot declare dependencyOverrides.
plugin(Worker.fork('europe'), { deploy: false, dependencyOverrides: [] })
// @ts-expect-error An atomic credential cannot be bound piecemeal.
plugin(Worker, { config: { credentials: { id: fromEnv('ID'), key: fromEnv('KEY') } } })
// @ts-expect-error The inner input type is checked.
plugin(Worker, { config: { bots: { support: { token: inlineSecret(1) } } } })
// @ts-expect-error Bare node objects are not declarations.
defineHostApplication(() => ({ plugins: [{ plugin: Worker }] }))

const envOpts: EnvOptions = { format: 'json', optional: true }
const fileOpts: FileOptions = { format: 'text', trimTrailingNewline: true }
void envOpts
void fileOpts
const json = fromFile('config.json', { format: 'json' })
const text = fromFile('value.txt', { format: 'text', trimTrailingNewline: false })
const binary = fromFile('bytes.bin', { format: 'binary' })
const trimmed = fromFile('value.txt', { trimTrailingNewline: true })
const inferredFile = fromFile('value.json')
const textEnv = fromEnv('TEXT', { format: 'text' })
const jsonEnv = fromEnv('JSON', { format: 'json' })
expectTypeOf(json).toEqualTypeOf<FileValueRef<'json'>>()
expectTypeOf(text).toEqualTypeOf<FileValueRef<'text'>>()
expectTypeOf(binary).toEqualTypeOf<FileValueRef<'binary'>>()
expectTypeOf(trimmed).toEqualTypeOf<FileValueRef<'text'>>()
expectTypeOf(textEnv).toEqualTypeOf<EnvValueRef<'text'>>()
expectTypeOf(jsonEnv).toEqualTypeOf<EnvValueRef<'json'>>()
expectTypeOf(inlineSecret(null)).toEqualTypeOf<SecretValueRef<null>>()
inlineSecret('')
inlineSecret({ optional: undefined, key: 'fixture' })
const formats = { format: Math.random() > 0.5 ? ('text' as const) : ('json' as const) }
expectTypeOf(fromFile('source', formats)).toEqualTypeOf<FileValueRef<'text' | 'json'>>()
expectTypeOf(fromEnv('SOURCE', formats)).toEqualTypeOf<EnvValueRef<'text' | 'json'>>()

// @ts-expect-error 'auto' is not a public EnvInputFormat option.
fromEnv('VALUE', { format: 'auto' })
// @ts-expect-error 'auto' is not a public FileInputFormat option.
fromFile('config.json', { format: 'auto' })
// @ts-expect-error Newline trimming only applies to text files.
fromFile('config.json', { format: 'json', trimTrailingNewline: false })
const invalidFileOptions = { format: 'binary', trimTrailingNewline: true } as const
// @ts-expect-error The options remain mutually exclusive in variables.
fromFile('bytes.bin', invalidFileOptions)
// @ts-expect-error Invalid binding options remain excess properties.
fromFile('value.txt', { format: 'text', trimTrailingNewLine: true })
// @ts-expect-error undefined does not supply a credential.
inlineSecret(undefined)
// @ts-expect-error Bindings cannot supply a credential inside inlineSecret().
inlineSecret(fromEnv('VALUE'))
// @ts-expect-error A reference remains invalid inside a compound credential.
inlineSecret({ token: [fromFile('secret.txt')] })

plugin(Worker, { config: json })
plugin(Worker, { config: inferredFile })
plugin(Worker, {
	config: {
		nested: { count: json },
		list: jsonEnv,
		bytes: binary,
		optionalBytes: binary,
		nullValue: jsonEnv,
		undefinedValue: undefined,
		open: binary,
		credentials: jsonEnv,
		credentialBytes: binary,
		optionalCredentialBytes: binary,
	},
	vault: { json, text, binary, textEnv },
})
// @ts-expect-error A top-level file layer must use JSON or inferred format without trimTrailingNewline.
plugin(Worker, { config: text })
// @ts-expect-error A file ref with trimTrailingNewline cannot be passed as a JSON layer.
plugin(Worker, { config: trimmed })
// @ts-expect-error The restriction applies to file layers in arrays and forks.
plugin(Worker.fork('east'), { config: [binary] })
// @ts-expect-error A number cannot be supplied as text.
plugin(Worker, { config: { nested: { count: text } } })
// @ts-expect-error A file ref with trimTrailingNewline cannot be passed to a JSON field.
plugin(Worker, { config: { nested: { count: trimmed } } })
// @ts-expect-error An array as a whole uses JSON, not raw text.
plugin(Worker, { config: { list: textEnv } })
// @ts-expect-error An object credential cannot use a text transport.
plugin(Worker, { config: { credentials: textEnv } })
// @ts-expect-error A string credential cannot be supplied as bytes.
plugin(Worker, { config: { bots: { ops: { token: binary } } } })
// @ts-expect-error Bytes require an explicitly binary file.
plugin(Worker, { config: { bytes: inferredFile } })
// @ts-expect-error An environment reference cannot supply a byte-array credential.
plugin(Worker, { config: { credentialBytes: jsonEnv } })
// @ts-expect-error An optional byte array still requires an explicitly binary file.
plugin(Worker, { config: { optionalBytes: inferredFile } })
// @ts-expect-error An optional byte-array credential cannot use an environment reference.
plugin(Worker, { config: { optionalCredentialBytes: fromEnv('BYTES') } })
// @ts-expect-error A schema that only accepts undefined has no external transport.
plugin(Worker, { config: { undefinedValue: jsonEnv } })

const portable = plugin(Worker, { config: { open: { token: fromEnv('TOKEN') } } })
const portableFork = plugin(Worker.fork('east'), { config: { open: { token: fromEnv('TOKEN') } } })
const nodeOnly = plugin(Worker, { config: { open: { token: text } } })
const nodeOnlyFork = plugin(Worker.fork('east'), { config: { open: { token: text } } })
expectTypeOf(portable).toEqualTypeOf<HostPluginDeclaration<typeof Worker, false>>()
expectTypeOf(portableFork).toEqualTypeOf<HostPluginDeclaration<PluginFork<typeof Worker>, false>>()
expectTypeOf(nodeOnly).toEqualTypeOf<HostPluginDeclaration<typeof Worker, true>>()
expectTypeOf(nodeOnlyFork).toEqualTypeOf<HostPluginDeclaration<PluginFork<typeof Worker>, true>>()
void createHost({ plugins: [Worker, Worker.fork('west'), portable, nodeOnly, nodeOnlyFork] })
void startHost(() => ({ plugins: [nodeOnly, nodeOnlyFork] }))
void createEmbeddedHost({ plugins: [Worker, Worker.fork('west'), portable, portableFork] })
const portableApp = definePortableApplication(() => ({
	plugins: [Worker, portableFork],
}))
createWorkerHost(portableApp)
// PortableApplicationFactory is directly assignable to HostApplicationFactory and startHost().
const asHostFactory: HostApplicationFactory = portableApp
void asHostFactory
void startHost(portableApp)
declare const typedPortable: PortableApplicationFactory
void startHost(typedPortable)

// @ts-expect-error No overload should infer an options type that absorbs extra keys.
plugin(Worker, { config: json, autoStart: true, typo: 1 })
// @ts-expect-error The portable overload also rejects excess top-level options.
plugin(Worker, { autoStart: true, typo: 1 })
// @ts-expect-error Extra fields remain checked on forks.
plugin(Worker.fork('east'), { config: json, typo: 1 })
// @ts-expect-error A file layer does not make other layers accept unknown fields.
plugin(Worker, { config: [json, { typo: 1 }] })
// @ts-expect-error The portable factory rejects Node declarations imported from other modules.
definePortableApplication(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error The portable factory rejects Node fork declarations from other modules.
definePortableApplication(() => ({ plugins: [nodeOnlyFork] }))
// @ts-expect-error Embedded Host rejects a Node declaration from another module.
void createEmbeddedHost({ plugins: [nodeOnly] })
// @ts-expect-error Embedded application startup rejects a Node declaration from another module.
void startEmbeddedHost(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error Worker Host rejects a Node declaration from another module.
createWorkerHost(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error The application entry exposes just the portable overload.
portablePlugin(Worker, { config: json })
// @ts-expect-error Embedded forks cannot use file references.
embeddedPlugin(Worker.fork('west'), { config: { bots: { ops: { token: text } } } })
// @ts-expect-error The Cloudflare entry rejects file references in the node vault.
workerPlugin(Worker, { vault: { token: text } })

declare const Unannotated: PluginConstructor
declare const discoveredDefault: PluginDefaultNodeAddress
declare const discoveredFork: PluginForkNodeAddress
const WorkerRef = definePluginRef<Worker>()
plugin(Unannotated, { config: { arbitrary: { token: text } } })
portablePlugin(Unannotated, { config: { arbitrary: { token: textEnv } } })
// @ts-expect-error The portable entry also checks nested values of unannotated plugins.
portablePlugin(Unannotated, { config: { arbitrary: { token: text } } })
void createHost({
	externalPlugins: [
		{ target: WorkerRef.nodeAddress(), autoStart: true },
		{ target: WorkerRef.nodeAddress('east'), deploy: false, config: { nested: { count: 1 } } },
		{ target: discoveredDefault, config: { a: 1 } },
		{ target: discoveredFork, deploy: true, autoStart: true },
	],
})
void createHost({
	// @ts-expect-error Bare PluginRef cannot be passed as an externalPlugins target.
	externalPlugins: [{ target: WorkerRef, autoStart: true }],
})
void createHost({
	// @ts-expect-error Default targets cannot declare deploy.
	externalPlugins: [{ target: discoveredDefault, deploy: false }],
})
void createHost({
	// @ts-expect-error Fork targets with deploy: false cannot enable autoStart.
	externalPlugins: [{ target: discoveredFork, deploy: false, autoStart: true }],
})
void createEmbeddedHost({
	// @ts-expect-error A raw options array cannot bypass the restriction on discovered nodes.
	externalPlugins: [{ target: discoveredDefault, config: [{ token: text }] }],
})
// @ts-expect-error A FileValueRef cannot pass as an object layer for an unannotated plugin.
plugin(Unannotated, { config: text })

class NoConfig extends BasePlugin {
	static readonly forkable = true
}
class PlainUnconfigured extends BasePlugin {}
plugin(NoConfig, { autoStart: true, vault: { token: text } })
plugin(NoConfig.fork('east'), { autoStart: true, vault: { token: text } })
plugin(PlainUnconfigured, { autoStart: true, vault: { token: text } })
// @ts-expect-error An explicitly unconfigured plugin cannot receive even an empty config.
plugin(NoConfig, { config: {} })
// @ts-expect-error A plugin without $spec cannot receive config.
plugin(PlainUnconfigured, { config: {} })
// @ts-expect-error A plugin without forkable = true cannot fork.
PlainUnconfigured.fork('east')
// @ts-expect-error A file cannot provide config to an unconfigured fork.
plugin(NoConfig.fork('east'), { config: json })

class Leaf extends PluginPart {
	declare static readonly $spec: typeof schema
}
class Empty extends PluginPart {}
class Branch extends PluginPart {
	declare static readonly $spec: {
		readonly parts: { readonly handler: typeof Leaf; readonly empty: typeof Empty }
	}
}
const owner = v.object({ count: v.number() })
class Composite extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: {
		readonly config: typeof owner
		readonly parts: { readonly branch: typeof Branch }
	}
}
plugin(Composite, {
	config: {
		count: jsonEnv,
		branch: { handler: { credentials: inlineSecret({ id: 'a', key: 'b' }) } },
	},
})
plugin(Composite.fork('east'), {
	config: { branch: { handler: { bytes: binary } } },
})
portablePlugin(Composite, { config: { branch: { handler: { nested: { count: 1 } } } } })
// @ts-expect-error Composite branches without config are omitted.
plugin(Composite, { config: { branch: { empty: {} } } })
// @ts-expect-error Nested Parts use the same schema rules as plugins.
plugin(Composite, { config: { branch: { handler: { nested: { count: '1' } } } } })
// @ts-expect-error Nested configured Parts cannot use file inputs on a portable Host.
portablePlugin(Composite, { config: { branch: { handler: { bytes: binary } } } })

// Strong typing on host.config.* and host.forks.ensure
declare const host: PluginHost
declare const dynamicAddress: PluginNodeAddress
void (async () => {
	const res = await host.config.get(Worker)
	if (res.ok) {
		expectTypeOf(res.config.enabled).toEqualTypeOf<boolean>()
		expectTypeOf(res.config.nested.count).toEqualTypeOf<number>()
	}
	const forkRes = await host.config.get(Worker.fork('east'))
	if (forkRes.ok) {
		expectTypeOf(forkRes.config.enabled).toEqualTypeOf<boolean>()
	}
	await host.config.patch(Worker, { set: { nested: { count: 3 } } })
	await host.config.patch(Worker.fork('east'), { set: { enabled: true } })
	await host.config.validate(Worker, { set: { nested: { count: 4 } } })
	await host.config.patch(dynamicAddress, { set: { arbitrary: 'ok' } })
	// @ts-expect-error Wrong field type rejected on host.config.patch.
	await host.config.patch(Worker, { set: { nested: { count: 'bad' } } })
	// @ts-expect-error Unknown field rejected on host.config.validate.
	await host.config.validate(Worker.fork('east'), { set: { typo: 1 } })
	// @ts-expect-error Unconfigured plugin rejects config patch set.
	await host.config.patch(PlainUnconfigured, { set: { anything: 1 } })

	await host.forks.ensure(Worker.fork('east'), { config: { nested: { count: 5 } } })
	await host.forks.ensure(NoConfig.fork('east'), { autoStart: true })
	await host.forks.ensure(discoveredFork, { config: { arbitrary: 1 } })
	// @ts-expect-error Wrong config type rejected on host.forks.ensure.
	await host.forks.ensure(Worker.fork('east'), { config: { nested: { count: 'bad' } } })
	// @ts-expect-error Unconfigured fork rejects config on host.forks.ensure.
	await host.forks.ensure(NoConfig.fork('east'), { config: { any: 1 } })

	await host.deployment.previewPending()
})()
