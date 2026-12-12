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
	it('lowers Plugin and PluginPart config declarations to their distinct owners', async () => {
		const result = await transform(`
			import * as v from 'valibot'
			import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
			const PartConfig = v.object({ size: v.optional(v.number(), 10) })
			class CachePart extends PluginPart<OwnerPlugin> {
				readonly config = this.configs.use(PartConfig)
			}
			@Plugin() class OwnerPlugin extends BasePlugin {
				readonly config = this.configs.use(v.object({ enabled: v.boolean() }))
			}
		`)

		expect(result?.code).toContain('__setPluginPartConfig as __pluxelSetPluginPartConfig')
		expect(result?.code).toContain(
			'__pluxelSetPluginPartConfig(CachePart, { abiVersion: 3, fieldName: "config"',
		)
		expect(result?.code).toContain(
			'__pluxelSetPluginConfig(OwnerPlugin, { abiVersion: 3, fieldName: "config"',
		)
	})

	it('lowers one object config schema to the unified Plugin config fact', async () => {
		const result = await transform(`
			import * as v from 'valibot'
			import { BasePlugin, Plugin } from '@pluxel/core'
			const OrdersConfig = v.object({ batchSize: v.optional(v.number(), 10) })
			@Plugin({ displayName: 'Orders' })
			export class OrdersPlugin extends BasePlugin {
				private readonly config = this.configs.use(OrdersConfig)
			}
		`)

		expect(result?.code).toContain(
			'import { __setPluginConfig as __pluxelSetPluginConfig } from "@pluxel/core/toolchain"',
		)
		expect(result?.code).toContain(
			'__pluxelSetPluginConfig(OrdersPlugin, { abiVersion: 3, fieldName: "config", schema: OrdersConfig, source: "v.object({batchSize:v.optional(v.number(),10)})" })',
		)
	})

	it.each(['v.strictObject({})', 'v.looseObject({})', 'v.pipe(v.object({}))', 'settings.schema()'])(
		'accepts %s both inline and through a module const',
		async (schema) => {
			for (const expression of [schema, 'Schema']) {
				const result = await transform(`
					import * as v from 'valibot'
					import * as core from '@pluxel/core'
					import * as settings from './settings'
					const Schema = ${schema}
					export class Part extends core.PluginPart {
						cfg = this['configs'].use(${expression})
					}
				`)
				expect(result?.code).toContain('__pluxelSetPluginPartConfig(Part')
			}
		},
	)

	it.each([
		['init() { this.configs.use(Schema) }', 'instance field'],
		['constructor() { super(); this.configs.use(Schema) }', 'instance field'],
		['cfg = () => this.configs.use(Schema)', 'instance field'],
		['static cfg = this.configs.use(Schema)', 'instance field'],
		['[field] = this.configs.use(Schema)', 'field name must be static'],
		['cfg = this.configs.use(Alias)', 'ObjectSchema'],
	])('rejects an unextractable declaration %s', async (member, message) => {
		await expect(
			transform(`
			import { BasePlugin, Plugin as Mark } from '@pluxel/core'
			import { string as scalar } from 'valibot'
			const Schema = scalar()
			const Alias = Schema
			@Mark() export class P extends BasePlugin { ${member} }
		`),
		).rejects.toThrow(message)
	})

	it('preserves the existing normalized schema-source transport across modules', async () => {
		await using fixture = await createFixture({
			'schema.ts': `
				import * as valibot from 'valibot'
				const Enabled = valibot.boolean()
				export const OrdersConfig = valibot.object({ enabled: Enabled })
			`,
			'plugin.ts': `
				import { OrdersConfig } from './schema'
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin() export class OrdersPlugin extends BasePlugin {
					config = this.configs.use(OrdersConfig)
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

		expect(result?.code).toContain('schema: OrdersConfig')
		expect(result?.code).toContain('source: "v.object({enabled:v.boolean()})"')
	})

	it('canonicalizes named Valibot and valibot-form imports for the Workbench renderer', async () => {
		const result = await transform(`
			import { object, pipe, string } from 'valibot'
			import { formMeta as meta, stringMeta } from 'valibot-form'
			import { BasePlugin, Plugin } from '@pluxel/core'
			const Schema = object({ name: pipe(string(), meta({ title: 'Name' }), stringMeta({ placeholder: 'Your name' })) })
			@Plugin() export class P extends BasePlugin {
				config = this.configs.use(Schema)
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
				import { BasePlugin, Plugin } from '${source}'
				@Plugin() export class P extends BasePlugin {
					config = this.configs.use(v.object({ enabled: v.boolean() }))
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
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					a = this.configs.use(v.object({ a: v.string() }))
					b = this.configs.use(v.object({ b: v.string() }))
				}
			`,
			message: 'at most one ObjectSchema',
		},
		{
			name: '#private config',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					#config = this.configs.use(v.object({ a: v.string() }))
				}
			`,
			message: 'must not use #private',
		},
		{
			name: 'unmarked config owner',
			code: `
				import * as v from 'valibot'
				class Feature { config = this.configs.use(v.object({ a: v.string() })) }
			`,
			message: 'is not a concrete @Plugin',
		},
		{
			name: 'scalar schema',
			code: `
				import * as v from 'valibot'
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin() export class P extends BasePlugin {
					config = this.configs.use(v.string())
				}
			`,
			message: 'requires an object schema',
		},
	])('rejects $name', async ({ code, message }) => {
		await expect(transform(code)).rejects.toThrow(message)
	})

	it('ignores modules without Plugin config declarations', async () => {
		const result = await transform('type ServiceCtor = new (ctx: unknown) => unknown')
		expect(result).toBeNull()
	})

	it('checks explicit schema contracts in modules without configs.use()', async () => {
		const code = `
			import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin } from '@pluxel/core'
			@Plugin()
			export class Empty extends BasePlugin {
				declare static readonly [CONFIG_SCHEMA]: never
			}
		`
		await expect(transform(code)).resolves.toBeNull()
		await expect(transform(code.replace(': never', ': typeof Missing'))).rejects.toThrow(
			'must reference the schema passed to configs.use()',
		)
	})
})
