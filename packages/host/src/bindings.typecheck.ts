import {
	CONFIG_SCHEMA,
	PluginPart,
	secret,
	type CompositeConfigSchema,
	type PluginConstructor,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import { createHost, startHost } from '@pluxel/host'
import {
	defineHostApplication as definePortableApplication,
	plugin as portablePlugin,
} from '@pluxel/host/application'
import { createWorkerHost, plugin as workerPlugin } from '@pluxel/host/cloudflare'
import {
	createHost as createEmbeddedHost,
	plugin as embeddedPlugin,
	startHost as startEmbeddedHost,
} from '@pluxel/host/embedded'
import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import { defineHostApplication } from './node-application'
import {
	fromEnv,
	fromFile,
	fromSecret,
	plugin,
	type EnvValueRef,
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
declare const Worker: PluginConstructor & { readonly [CONFIG_SCHEMA]: typeof schema }

defineHostApplication(() => ({
	plugins: [
		plugin(Worker, {
			config: [
				fromFile('config.json'),
				{
					enabled: fromEnv('ENABLED'),
					nested: { count: 2 },
					bots: { support: { token: fromSecret('fixture') } },
					credentials: fromSecret({ id: 'id', key: 'key' }),
					backend: { type: 'remote', password: fromFile('password') },
				},
			],
			forks: { europe: { config: { bots: { ops: { token: fromEnv('BOT') } } } } },
		}),
	],
}))

// @ts-expect-error Unknown config field.
plugin(Worker, { config: { typo: 1 } })
// @ts-expect-error Literal credential.
plugin(Worker, { config: { bots: { support: { token: 'literal' } } } })
// @ts-expect-error Forks enforce the same contract.
plugin(Worker, { forks: { europe: { config: { credentials: { id: 'id', key: 'key' } } } } })
// @ts-expect-error An atomic credential cannot be bound piecemeal.
plugin(Worker, { config: { credentials: { id: fromEnv('ID'), key: fromEnv('KEY') } } })
// @ts-expect-error The inner input type is checked.
plugin(Worker, { config: { bots: { support: { token: fromSecret(1) } } } })
// @ts-expect-error Bare node objects are not declarations.
defineHostApplication(() => ({ plugins: [{ plugin: Worker }] }))

const json = fromFile('config.json', { format: 'json' })
const text = fromFile('value.txt', { format: 'text', trimTrailingNewline: false })
const binary = fromFile('bytes.bin', { format: 'binary' })
const automatic = fromFile('value.txt', { trimTrailingNewline: true })
const textEnv = fromEnv('TEXT', { format: 'text' })
const jsonEnv = fromEnv('JSON', { format: 'json' })
expectTypeOf(json).toEqualTypeOf<FileValueRef<'json'>>()
expectTypeOf(text).toEqualTypeOf<FileValueRef<'text'>>()
expectTypeOf(binary).toEqualTypeOf<FileValueRef<'binary'>>()
expectTypeOf(automatic).toEqualTypeOf<FileValueRef<'auto'>>()
expectTypeOf(fromEnv('VALUE')).toEqualTypeOf<EnvValueRef<'auto'>>()
expectTypeOf(textEnv).toEqualTypeOf<EnvValueRef<'text'>>()
expectTypeOf(jsonEnv).toEqualTypeOf<EnvValueRef<'json'>>()
expectTypeOf(fromSecret(null)).toEqualTypeOf<SecretValueRef<null>>()
fromSecret('')
fromSecret({ optional: undefined, key: 'fixture' })
const formats = { format: Math.random() > 0.5 ? ('text' as const) : ('json' as const) }
expectTypeOf(fromFile('source', formats)).toEqualTypeOf<FileValueRef<'text' | 'json'>>()
expectTypeOf(fromEnv('SOURCE', formats)).toEqualTypeOf<EnvValueRef<'text' | 'json'>>()

// @ts-expect-error Newline trimming only applies to text or automatic files.
fromFile('config.json', { format: 'json', trimTrailingNewline: false })
const invalidFileOptions = { format: 'binary', trimTrailingNewline: true } as const
// @ts-expect-error The options remain mutually exclusive in variables.
fromFile('bytes.bin', invalidFileOptions)
// @ts-expect-error Invalid binding options remain excess properties.
fromFile('value.txt', { format: 'text', trimTrailingNewLine: true })
// @ts-expect-error undefined does not supply a credential.
fromSecret(undefined)
// @ts-expect-error Bindings cannot supply a credential inside fromSecret().
fromSecret(fromEnv('VALUE'))
// @ts-expect-error A reference remains invalid inside a compound credential.
fromSecret({ token: [fromFile('secret.txt')] })

plugin(Worker, { config: json })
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
// @ts-expect-error A top-level file layer must use JSON or automatic format.
plugin(Worker, { config: text })
// @ts-expect-error The restriction applies to file layers in arrays and forks.
plugin(Worker, { forks: { east: { config: [binary] } } })
// @ts-expect-error A number cannot be supplied as text.
plugin(Worker, { config: { nested: { count: text } } })
// @ts-expect-error An array as a whole uses JSON, not raw text.
plugin(Worker, { config: { list: textEnv } })
// @ts-expect-error An object credential cannot use a text transport.
plugin(Worker, { config: { credentials: textEnv } })
// @ts-expect-error A string credential cannot be supplied as bytes.
plugin(Worker, { config: { bots: { ops: { token: binary } } } })
// @ts-expect-error Bytes require an explicitly binary file.
plugin(Worker, { config: { bytes: automatic } })
// @ts-expect-error An environment reference cannot supply a byte-array credential.
plugin(Worker, { config: { credentialBytes: jsonEnv } })
// @ts-expect-error An optional byte array still requires an explicitly binary file.
plugin(Worker, { config: { optionalBytes: automatic } })
// @ts-expect-error An optional byte-array credential cannot use an environment reference.
plugin(Worker, { config: { optionalCredentialBytes: fromEnv('BYTES') } })
// @ts-expect-error A schema that only accepts undefined has no external transport.
plugin(Worker, { config: { undefinedValue: jsonEnv } })

const portable = plugin(Worker, { config: { open: { token: fromEnv('TOKEN') } } })
const nodeOnly = plugin(Worker, { config: { open: { token: text } } })
expectTypeOf(portable).toEqualTypeOf<HostPluginDeclaration<typeof Worker, false>>()
expectTypeOf(nodeOnly).toEqualTypeOf<HostPluginDeclaration<typeof Worker, true>>()
void createHost({ plugins: [portable, nodeOnly] })
void startHost(() => ({ plugins: [nodeOnly] }))
void createEmbeddedHost({ plugins: [portable] })
createWorkerHost(definePortableApplication(() => ({ plugins: [portable] })))

// @ts-expect-error No overload should infer an options type that absorbs extra keys.
plugin(Worker, { config: json, autoStart: true, typo: 1 })
// @ts-expect-error The portable overload also rejects excess top-level options.
plugin(Worker, { autoStart: true, typo: 1 })
// @ts-expect-error Extra fields remain checked inside forks.
plugin(Worker, { forks: { east: { config: json, typo: 1 } } })
// @ts-expect-error A file layer does not make other layers accept unknown fields.
plugin(Worker, { config: [json, { typo: 1 }] })
// @ts-expect-error The portable factory rejects Node declarations imported from other modules.
definePortableApplication(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error Embedded Host rejects a Node declaration from another module.
void createEmbeddedHost({ plugins: [nodeOnly] })
// @ts-expect-error Embedded application startup rejects a Node declaration from another module.
void startEmbeddedHost(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error Worker Host rejects a Node declaration from another module.
createWorkerHost(() => ({ plugins: [nodeOnly] }))
// @ts-expect-error The application entry exposes just the portable overload.
portablePlugin(Worker, { config: json })
// @ts-expect-error Embedded forks cannot use file references.
embeddedPlugin(Worker, { forks: { west: { config: { bots: { ops: { token: text } } } } } })
// @ts-expect-error The Cloudflare entry rejects file references in the node vault.
workerPlugin(Worker, { vault: { token: text } })

declare const Unannotated: PluginConstructor
declare const discovered: PluginDefinitionAddress
plugin(Unannotated, { config: { arbitrary: { token: text } } })
portablePlugin(Unannotated, { config: { arbitrary: { token: textEnv } } })
// @ts-expect-error The portable entry also checks nested values of unannotated plugins.
portablePlugin(Unannotated, { config: { arbitrary: { token: text } } })
// @ts-expect-error A raw options array cannot bypass the restriction on discovered nodes.
void createEmbeddedHost({ pluginNodes: [{ definition: discovered, config: [{ token: text }] }] })
// @ts-expect-error A FileValueRef cannot pass as an object layer for an unannotated plugin.
plugin(Unannotated, { config: text })

declare const NoConfig: PluginConstructor & { readonly [CONFIG_SCHEMA]: never }
plugin(NoConfig, { autoStart: true, vault: { token: text }, forks: { east: {} } })
// @ts-expect-error An explicitly unconfigured plugin cannot receive even an empty config.
plugin(NoConfig, { config: {} })
// @ts-expect-error A file cannot provide config to an unconfigured fork.
plugin(NoConfig, { forks: { east: { config: json } } })

class Leaf extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: typeof schema
}
class Empty extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: never
}
class Branch extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: CompositeConfigSchema<
		never,
		{ handler: typeof Leaf; empty: typeof Empty }
	>
}
const owner = v.object({ count: v.number() })
declare const Composite: PluginConstructor & {
	readonly [CONFIG_SCHEMA]: CompositeConfigSchema<typeof owner, { branch: typeof Branch }>
}
plugin(Composite, {
	config: {
		count: jsonEnv,
		branch: { handler: { credentials: fromSecret({ id: 'a', key: 'b' }) } },
	},
	forks: { east: { config: { branch: { handler: { bytes: binary } } } } },
})
portablePlugin(Composite, { config: { branch: { handler: { nested: { count: 1 } } } } })
// @ts-expect-error Composite branches without config are omitted.
plugin(Composite, { config: { branch: { empty: {} } } })
// @ts-expect-error Nested Parts use the same schema rules as plugins.
plugin(Composite, { config: { branch: { handler: { nested: { count: '1' } } } } })
// @ts-expect-error Nested configured Parts cannot use file inputs on a portable Host.
portablePlugin(Composite, { config: { branch: { handler: { bytes: binary } } } })
