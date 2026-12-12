import { dirname, resolve } from 'node:path'
import { createFixture } from 'fs-fixture'
import { describe, expect, it } from 'vitest'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../../src/compiler/config-schema'
import { parseStaticRuntimeDeclaration } from '../../src/compiler/deploy-env/analyze'
import { parseStandaloneWithLang } from '../../src/compiler/ast'

const schema = `
	import * as v from 'valibot'
	import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin, PluginPart, secret } from '@pluxel/core'
	import type { CompositeConfigSchema as Composite } from '@pluxel/core'
	export const Schema = v.object({
		limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Concurrent requests.')),
		bots: v.record(v.string(), v.variant('type', [
			v.object({ type: v.literal('public'), label: v.string() }),
			v.object({ type: v.literal('private'), token: v.optional(secret(v.string())) }),
		])),
	})
	export class Auth extends PluginPart {
		declare static readonly [CONFIG_SCHEMA]: typeof AuthConfig
		readonly settings = this.configs.use(AuthConfig)
	}
	const AuthConfig = v.object({ token: secret(v.string()) })
	@Plugin({ forkable: true })
	export class Alpha extends BasePlugin {
		declare static readonly [CONFIG_SCHEMA]: Composite<typeof Schema, { auth: typeof Auth }>
		private readonly settings = this.configs.use(Schema)
		readonly auth = this.parts.use(Auth)
	}
	throw Error('Schema source is never evaluated')
`
const entry = (declarations: string) => `
	import { defineHostApplication, fromEnv as env, fromFile, fromSecret, plugin } from '@pluxel/host'
	import { Alpha } from './plugin'
	export default defineHostApplication(() => ({ name: 'fixture', ${declarations} }))
`

const namespacePartOwner = `
	import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin } from '@pluxel/core'
	import * as parts from './part'
	@Plugin()
	export class Alpha extends BasePlugin {
		declare static readonly [CONFIG_SCHEMA]: never
		readonly auth = this.parts.use(parts.Auth)
	}
`

function resolver() {
	return createConfigSchemaSourceResolver({
		async resolve(source: string, importer: string) {
			if (!source.startsWith('.')) return null
			const path = resolve(dirname(importer), source)
			return {
				id: path.endsWith('.ts') ? path : path + '.ts',
				external: false,
				moduleSideEffects: null as null,
				meta: {},
			}
		},
	} as never)
}

async function checkContracts(code: string, id = 'plugin.ts') {
	const ast = parseStandaloneWithLang(code, id)!
	const facts = extractConfigDeclarationFacts(ast, code, id, (message) => {
		throw Error(message)
	})
	await assertConfigDeclarationContracts(facts.module, facts.declarations, resolver())
}

async function parse(code: string, files: Record<string, string> = {}) {
	await using fixture = await createFixture({ 'plugin.ts': schema, 'entry.ts': code, ...files })
	const id = fixture.getPath('entry.ts')
	const ast = parseStandaloneWithLang(code, id)!
	return await parseStaticRuntimeDeclaration({
		ast,
		code,
		id,
		requireStaticPlugins: true,
		sourceResolver: resolver(),
		error(message): never {
			throw Error(message)
		},
	})
}

describe('static application configuration', () => {
	it('follows the plugin schema, dynamic keys, variants and PluginPart declarations', async () => {
		const facts = await parse(
			entry(`
			plugins: [plugin(Alpha, {
				config: [fromFile('base.json'), {
					limit: env('LIMIT'),
					bots: { support: { type: 'private', token: env('BOT_TOKEN') } },
					auth: { token: fromFile('/run/secrets/auth') },
				}],
				vault: { signing: env('SIGNING_KEY') },
				forks: { inherited: {}, eu: { config: { auth: { token: env('EU_AUTH') } } } },
			})],
		`),
		)
		expect(facts.plugins).toMatchObject([{ local: 'Alpha' }])
		expect(
			facts.targets.map(({ environmentName, path, forkId }) => ({ environmentName, path, forkId })),
		).toEqual([
			{ environmentName: 'LIMIT', path: ['limit'], forkId: undefined },
			{ environmentName: 'BOT_TOKEN', path: ['bots', 'support', 'token'], forkId: undefined },
			{ environmentName: 'SIGNING_KEY', path: ['signing'], forkId: undefined },
			{ environmentName: 'LIMIT', path: ['limit'], forkId: 'inherited' },
			{ environmentName: 'BOT_TOKEN', path: ['bots', 'support', 'token'], forkId: 'inherited' },
			{ environmentName: 'EU_AUTH', path: ['auth', 'token'], forkId: 'eu' },
		])
		expect(facts.environmentExample).toContain(
			'# Concurrent requests.\n# Input: number (finite integer, >= 1)\n# LIMIT=',
		)
	})

	it('rejects unbranded nodes and credentials with literal values in any configuration layer', async () => {
		await expect(parse(entry('plugins: [{ plugin: Alpha }]'))).rejects.toThrow('must use plugin()')
		await expect(
			parse(
				entry(`
			plugins: [plugin(Alpha, { config: [
				{ bots: { support: { type: 'private', token: 'SENSITIVE' } } },
				{ bots: { support: { token: fromSecret('other') } } },
			] })],
		`),
			),
		).rejects.toThrow('Literal secret at bots.support.token is not allowed in code configuration')
		await expect(
			parse(
				entry(
					"plugins: [plugin(Alpha, { config: { auth: { token: fromSecret('only-in-memory') } } })]",
				),
			),
		).resolves.toMatchObject({ targets: [] })
	})

	it('uses declared source identities without evaluating factories and rejects conflicting env transports', async () => {
		await expect(
			parse(
				entry(`
			plugins: [plugin(Alpha, { config: { limit: env('SHARED') }, vault: { signing: env('SHARED') } })],
		`),
			),
		).rejects.toThrow('conflicting derived transports')
		await expect(
			parse(entry(`plugins: [plugin(Alpha, { config: { limit: env(readName()) } })]`)),
		).rejects.toThrow('requires a literal input name')
		await expect(
			parse(entry(`plugins: [plugin(Alpha, { config: { missing: env('MISSING') } })]`)),
		).rejects.toThrow('path_not_found')
	})

	it.each([
		['secret(v.object({}))', /config root/],
		['v.object({ key: v.array(secret(v.string())) })', /array or tuple/],
		['v.object({ key: v.tuple([v.optional(secret(v.string()))]) })', /array or tuple/],
		['v.object({ key: v.optional(secret(v.string()), "literal") })', /non-undefined default/],
		['v.object({ key: secret(v.object({ inner: secret(v.string()) })) })', /contain another/],
	])('checks credential schema placement during tooling for %s', async (expression, expected) => {
		const code = schema.replace(
			/export const Schema = v.object\([\s\S]*?\)\n\texport class Auth/,
			`export const Schema = ${expression}\n\texport class Auth`,
		)
		await expect(checkContracts(code)).rejects.toThrow(expected)
	})

	it('accepts owner and PluginPart schema declarations together', async () => {
		await expect(checkContracts(schema)).resolves.toBeUndefined()
	})

	it.each([
		['typeof Schema, { auth:', 'typeof AuthConfig, { auth:', /Alpha.*must reference the schema/],
		['typeof AuthConfig\n', 'typeof Schema\n', /Auth.*must reference the schema/],
		['typeof AuthConfig\n', 'never\n', /Auth.*never requires no configs.use/],
		[
			'Composite<typeof Schema, { auth: typeof Auth }>',
			'never',
			/Alpha.*never requires no configs.use/,
		],
		[
			'Composite<typeof Schema, { auth: typeof Auth }>',
			'typeof Schema',
			/must use CompositeConfigSchema.*"auth"/,
		],
		[
			'Composite<typeof Schema, { auth: typeof Auth }>',
			'Composite<never, { auth: typeof Auth }>',
			/Alpha.*never requires no configs.use/,
		],
		['{ auth: typeof Auth }', '{}', /missing configured PluginPart "auth"/],
		[
			'{ auth: typeof Auth }',
			'{ other: typeof Auth }',
			/Part field "other" must name a this.parts.use/,
		],
		[
			'{ auth: typeof Auth }',
			'{ auth: typeof Alpha }',
			/Part field "auth" must reference the Part class/,
		],
	])(
		'checks the declaration contract when %s is replaced by %s',
		async (before, after, expected) => {
			await expect(checkContracts(schema.replace(before, after))).rejects.toThrow(expected)
		},
	)

	it('accepts never when neither the owner nor any mounted Part has config', async () => {
		const code = `
			import * as core from '@pluxel/core'
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
			class Empty extends core.PluginPart {
				declare static readonly [CONFIG_SCHEMA]: never
			}
			@core.Plugin()
			export default class NoConfig extends core.BasePlugin {
				declare static readonly [CONFIG_SCHEMA]: never
				empty = this.parts.use(Empty)
			}
		`
		await expect(checkContracts(code)).resolves.toBeUndefined()
	})

	it('rejects a namespace Part argument when checking a never config declaration', async () => {
		await expect(checkContracts(namespacePartOwner)).rejects.toThrow(
			'Alpha.auth expects parts.use(PluginPartClass) with one value identifier',
		)
	})

	it('rejects a namespace Part argument when projecting application config', async () => {
		await expect(
			parse(entry("plugins: [plugin(Alpha, { config: { auth: { token: 'fixture' } } })]"), {
				'plugin.ts': namespacePartOwner,
				'part.ts': schema,
			}),
		).rejects.toThrow('Alpha.auth expects parts.use(PluginPartClass) with one value identifier')
	})

	it('follows an imported default Part to its configured descendants', async () => {
		const composite = 'core.CompositeConfigSchema<never, { branch: typeof parts.default }>'
		const code = `
			import * as core from '@pluxel/core'
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
			import Branch from './part'
			import * as parts from './part'
			@core.Plugin()
			export default class Owner extends core.BasePlugin {
				declare static readonly [CONFIG_SCHEMA]: ${composite}
				branch = this.parts.use(Branch)
			}
		`
		await using fixture = await createFixture({
			'part.ts': `
				import * as core from '@pluxel/core'
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
				import * as v from 'valibot'
				const schema = v.object({ token: core.secret(v.string()) })
				class Leaf extends core.PluginPart {
					declare static readonly [CONFIG_SCHEMA]: typeof schema
					config = this.configs.use(schema)
				}
				export default class Branch extends core.PluginPart {
					declare static readonly [CONFIG_SCHEMA]: core.CompositeConfigSchema<
						never, { leaf: typeof Leaf }
					>
					leaf = this.parts.use(Leaf)
				}
			`,
			'plugin.ts': code,
		})
		const id = fixture.getPath('plugin.ts')
		await expect(checkContracts(code, id)).resolves.toBeUndefined()
		await expect(checkContracts(code.replace(composite, 'never'), id)).rejects.toThrow(
			'must use CompositeConfigSchema for configured PluginPart "branch"',
		)
	})
})
