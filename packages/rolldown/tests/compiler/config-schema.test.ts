import { createFixture } from 'fs-fixture'
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { configSchemaPlugin } from '../../src/compiler/config-schema'

async function transform(
	code: string,
	options: {
		id?: string
		resolve?: (source: string, importer: string) => Promise<{ id: string } | null>
	} = {},
) {
	const plugin = configSchemaPlugin()
	const hook = plugin.transform as {
		handler: (this: unknown, code: string, id: string) => unknown
	}
	return (await hook.handler.call(
		{
			error(message: string): never {
				throw new Error(message)
			},
			resolve: options.resolve,
		},
		code,
		options.id ?? '/repo/src/plugin.ts',
	)) as { code: string; map: null } | null
}

describe('configSchemaPlugin', () => {
	it('lowers Plugin and PluginPart config declarations to their distinct owners (ABI v4)', async () => {
		const result = await transform(`
			import * as v from 'valibot'
			import { BasePlugin, Plugin, PluginPart, PLUXEL_SPEC } from '@pluxel/core'
			const PartConfig = v.object({ size: v.optional(v.number(), 10) })
			class CachePart extends PluginPart<OwnerPlugin> {
				static readonly [PLUXEL_SPEC] = { config: PartConfig }
				readonly config = this.$use.config(PartConfig)
			}
			@Plugin() class OwnerPlugin extends BasePlugin {
				static readonly [PLUXEL_SPEC] = { config: v.object({ enabled: v.boolean() }) }
				readonly config = this.$use.config(OwnerPlugin[PLUXEL_SPEC].config)
			}
		`)

		expect(result?.code).toContain('__setPluginPartConfig as __pluxelSetPluginPartConfig')
		expect(result?.code).toContain(
			'__pluxelSetPluginPartConfig(CachePart, { abiVersion: 4, fieldName: "config"',
		)
		expect(result?.code).toContain(
			'__pluxelSetPluginConfig(OwnerPlugin, { abiVersion: 4, fieldName: "config", schema: OwnerPlugin[PLUXEL_SPEC].config, source: "v.object({enabled:v.boolean()})" })',
		)
	})

	it('lowers one object config schema to the unified Plugin config fact', async () => {
		const result = await transform(`
			import * as v from 'valibot'
			import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
			const OrdersConfig = v.object({ batchSize: v.optional(v.number(), 10) })
			@Plugin({ displayName: 'Orders' })
			export class OrdersPlugin extends BasePlugin {
				static readonly [PLUXEL_SPEC] = { config: OrdersConfig }
				private readonly config = this.$use.config(OrdersConfig)
			}
		`)

		expect(result?.code).toContain(
			'import { __setPluginConfig as __pluxelSetPluginConfig } from "@pluxel/core/toolchain"',
		)
		expect(result?.code).toContain(
			'__pluxelSetPluginConfig(OrdersPlugin, { abiVersion: 4, fieldName: "config", schema: OrdersConfig, source: "v.object({batchSize:v.optional(v.number(),10)})" })',
		)
	})

	it.each(['v.strictObject({})', 'v.looseObject({})', 'v.pipe(v.object({}))', 'settings.schema()'])(
		'accepts %s hoisted in [PLUXEL_SPEC] and through a module const',
		async (schema) => {
			for (const [specExpr, useExpr] of [
				[schema, 'Part[core.PLUXEL_SPEC].config'],
				['Schema', 'Schema'],
			] as const) {
				const result = await transform(`
					import * as v from 'valibot'
					import * as core from '@pluxel/core'
					import * as settings from './settings'
					const Schema = ${schema}
					export class Part extends core.PluginPart {
						static readonly [core.PLUXEL_SPEC] = { config: ${specExpr} }
						cfg = this['$use'].config(${useExpr})
					}
				`)
				expect(result?.code).toContain('__pluxelSetPluginPartConfig(Part')
			}
		},
	)

	it.each([
		['init() { this.$use.config(Schema) }', 'instance field'],
		['constructor() { super(); this.$use.config(Schema) }', 'instance field'],
		['cfg = () => this.$use.config(Schema)', 'instance field'],
		['static cfg = this.$use.config(Schema)', 'instance field'],
		['[field] = this.$use.config(Schema)', 'field name must be static'],
		[
			'static readonly [PLUXEL_SPEC] = { config: Alias }; cfg = this.$use.config(Alias)',
			'ObjectSchema',
		],
		[
			'static readonly [PLUXEL_SPEC] = { config: scalar() }; cfg = this.$use.config(P[PLUXEL_SPEC].config)',
			'ObjectSchema',
		],
	])('rejects an unextractable declaration %s', async (member, message) => {
		await expect(
			transform(`
			import { BasePlugin, Plugin as Mark, PLUXEL_SPEC } from '@pluxel/core'
			import { string as scalar } from 'valibot'
			const Schema = scalar()
			const Alias = Schema
			@Mark() export class P extends BasePlugin { ${member} }
		`),
		).rejects.toThrow(message)
	})

	it('preserves the existing normalized schema-source transport across modules including [PLUXEL_SPEC].config', async () => {
		await using fixture = await createFixture({
			'schema.ts': `
				import * as valibot from 'valibot'
				const Enabled = valibot.boolean()
				export const OrdersConfig = valibot.object({ enabled: Enabled })
			`,
			'plugin.ts': `
				import { OrdersConfig } from './schema'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class OrdersPlugin extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: OrdersConfig }
					config = this.$use.config(OrdersPlugin[PLUXEL_SPEC].config)
				}
			`,
		})
		const id = fixture.getPath('plugin.ts')
		const code = await readFile(id, 'utf8')
		const result = await transform(code, {
			id,
			resolve: async (source) =>
				source === './schema' ? { id: fixture.getPath('schema.ts') } : null,
		})

		expect(result?.code).toContain('schema: OrdersPlugin[PLUXEL_SPEC].config')
		expect(result?.code).toContain('source: "v.object({enabled:v.boolean()})"')
	})

	it('canonicalizes named Valibot and valibot-form imports for the Workbench renderer', async () => {
		const result = await transform(`
			import { object, pipe, string } from 'valibot'
			import { formMeta as meta, stringMeta } from 'valibot-form'
			import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
			const Schema = object({ name: pipe(string(), meta({ title: 'Name' }), stringMeta({ placeholder: 'Your name' })) })
			@Plugin() export class P extends BasePlugin {
				static readonly [PLUXEL_SPEC] = { config: Schema }
				config = this.$use.config(Schema)
			}
		`)

		expect(result?.code).toContain(
			"source: \"v.object({name:v.pipe(v.string(),f.formMeta({title:'Name'}),f.stringMeta({placeholder:'Your name'}))})\"",
		)
	})

	it.each(['@pluxel/core', '@pluxel/core/internal/test'])(
		'recognizes the formal test authoring facade %s',
		async (source) => {
			const result = await transform(`
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '${source}'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ enabled: v.boolean() }) }
					config = this.$use.config(P[PLUXEL_SPEC].config)
				}
			`)
			expect(result?.code).toContain('__pluxelSetPluginConfig(P')
		},
	)

	it.each([
		{
			name: 'two schemas',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ a: v.string() }) }
					a = this.$use.config(P[PLUXEL_SPEC].config)
					b = this.$use.config(v.object({ b: v.string() }))
				}
			`,
			message: 'at most one ObjectSchema',
		},
		{
			name: '#private config',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ a: v.string() }) }
					#config = this.$use.config(P[PLUXEL_SPEC].config)
				}
			`,
			message: 'must not use #private',
		},
		{
			name: 'unmarked config owner',
			code: `
				import * as v from 'valibot'
				class Feature { config = this.$use.config(v.object({ a: v.string() })) }
			`,
			message: 'is not a concrete @Plugin',
		},
		{
			name: 'scalar schema',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.string() }
					config = this.$use.config(P[PLUXEL_SPEC].config)
				}
			`,
			message: 'requires an object schema',
		},
		{
			name: 'missing [PLUXEL_SPEC] with this.$use.config',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin } from '@pluxel/core'
				const S = v.object({ a: v.string() })
				@Plugin() export class P extends BasePlugin {
					config = this.$use.config(S)
				}
			`,
			message: 'must declare static readonly [PLUXEL_SPEC]',
		},
		{
			name: 'duplicated inline schema between [PLUXEL_SPEC] and this.$use.config',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ a: v.string() }) }
					config = this.$use.config(v.object({ a: v.string() }))
				}
			`,
			message: 'reference it via this.$use.config(P[PLUXEL_SPEC].config)',
		},
		{
			name: 'abstract class declaring [PLUXEL_SPEC]',
			code: `
				import { BasePlugin, PLUXEL_SPEC } from '@pluxel/core'
				export abstract class Token extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { forkable: true } as const
				}
			`,
			message: 'abstract class must not declare [PLUXEL_SPEC]',
		},
		{
			name: 'PluginPart declaring forkable',
			code: `
				import { PluginPart, PLUXEL_SPEC } from '@pluxel/core'
				export class P extends PluginPart {
					static readonly [PLUXEL_SPEC] = { forkable: true } as const
				}
			`,
			message: 'PluginPart must not declare forkable',
		},
		{
			name: 'unknown key in [PLUXEL_SPEC]',
			code: `
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { extra: true }
				}
			`,
			message: 'unsupported field "extra"',
		},
		{
			name: 'non-true forkable in [PLUXEL_SPEC]',
			code: `
				import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { forkable: false }
				}
			`,
			message: 'forkable must be the boolean literal true',
		},
		{
			name: 'unconfigured Part listed in [PLUXEL_SPEC].parts',
			code: `
				import { BasePlugin, Plugin, PluginPart, PLUXEL_SPEC } from '@pluxel/core'
				class PlainPart extends PluginPart<P> {}
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { parts: { plain: PlainPart } }
					readonly plain = this.$use.part(PlainPart)
				}
			`,
			message: 'unconfigured PluginPart',
		},
		{
			name: 'missing configured Part in [PLUXEL_SPEC]',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PluginPart, PLUXEL_SPEC } from '@pluxel/core'
				const SubSchema = v.object({ n: v.number() })
				class SubPart extends PluginPart<P> {
					static readonly [PLUXEL_SPEC] = { config: SubSchema }
					readonly cfg = this.$use.config(SubSchema)
				}
				@Plugin() export class P extends BasePlugin {
					readonly sub = this.$use.part(SubPart)
				}
			`,
			message: 'mounts configured PluginPart "sub"',
		},
	])('rejects $name', async ({ code, message }) => {
		await expect(transform(code)).rejects.toThrow(message)
	})

	it('ignores modules without Plugin config declarations', async () => {
		const result = await transform('type ServiceCtor = new (ctx: unknown) => unknown')
		expect(result).toBeNull()
	})

	it('checks explicit [PLUXEL_SPEC] contracts in modules without this.$use.config()', async () => {
		const code = `
			import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'
			@Plugin()
			export class ForkableOnly extends BasePlugin {
				static readonly [PLUXEL_SPEC] = { forkable: true } as const
			}
		`
		await expect(transform(code)).resolves.toBeNull()
		await expect(
			transform(code.replace('{ forkable: true } as const', '{ config: Missing }')),
		).rejects.toThrow('declared without this.$use.config()')
	})

	it('verifies static secret placement through ClassName[PLUXEL_SPEC].config', async () => {
		await expect(
			transform(`
				import * as v from 'valibot'
				import { BasePlugin, Plugin, PLUXEL_SPEC, secret } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ items: v.array(secret()) }) }
					readonly config = this.$use.config(P[PLUXEL_SPEC].config)
				}
			`),
		).rejects.toThrow(/secret/i)
	})
})
