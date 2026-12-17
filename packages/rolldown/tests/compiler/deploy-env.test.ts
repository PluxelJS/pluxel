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
	import { BasePlugin, Plugin, PluginPart, PLUXEL_SPEC, secret } from '@pluxel/core'
	export const Schema = v.object({
		limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Concurrent requests.')),
		bots: v.record(v.string(), v.variant('type', [
			v.object({ type: v.literal('public'), label: v.string() }),
			v.object({ type: v.literal('private'), token: v.optional(secret(v.string())) }),
		])),
	})
	export class Auth extends PluginPart {
		static readonly [PLUXEL_SPEC] = { config: AuthConfig }
		readonly settings = this.$use.config(AuthConfig)
	}
	const AuthConfig = v.object({ token: secret(v.string()) })
	@Plugin()
	export class Alpha extends BasePlugin {
		static readonly [PLUXEL_SPEC] = {
			forkable: true,
			config: Schema,
			parts: { auth: Auth },
		} as const
		private readonly settings = this.$use.config(Schema)
		readonly auth = this.$use.part(Auth)
	}
	throw Error('Schema source is never evaluated')
`
const entry = (declarations: string, extraImports = '') => `
	import { defineApplication, fromEnv as env, fromFile, inlineSecret, plugin } from '@pluxel/host'
	import { Alpha } from './plugin'
	${extraImports}
	export default defineApplication(() => ({ name: 'fixture', ${declarations} }))
`

const namespacePartOwner = `
	import { BasePlugin, Plugin } from '@pluxel/core'
	import * as parts from './part'
	@Plugin()
	export class Alpha extends BasePlugin {
		readonly auth = this.$use.part(parts.Auth)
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
	it('follows the plugin schema, dynamic keys, variants and PluginPart declarations without silent fork inheritance', async () => {
		const facts = await parse(
			entry(`
			plugins: [plugin(Alpha, {
				config: [fromFile('base.json'), {
					limit: env('LIMIT'),
					bots: { support: { type: 'private', token: env('BOT_TOKEN') } },
					auth: { token: fromFile('/run/secrets/auth') },
				}],
				vault: { signing: env('SIGNING_KEY') },
				forks: { empty: {}, eu: { config: { auth: { token: env('EU_AUTH') } } } },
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
			{ environmentName: 'EU_AUTH', path: ['auth', 'token'], forkId: 'eu' },
		])
		expect(facts.environmentExample).toContain(
			'# Concurrent requests.\n# Input: number (finite integer, >= 1)\n# LIMIT=',
		)
	})

	it('resolves externalPlugins via PluginRef, definitionAddress(), resolvePluginDefinitionAddress(), literal, and Plugin identifier', async () => {
		const facts = await parse(
			entry(
				`
				plugins: [],
				externalPlugins: [
					{ definition: LocalRef, config: { limit: env('REF_LIMIT') } },
					{ definition: LocalRef.definitionAddress(), config: { auth: { token: env('REF_ADDR_TOKEN') } } },
					{ definition: Alpha.definitionAddress(), config: { limit: env('CLASS_ADDR_LIMIT') } },
					{ definition: resolvePluginDefinitionAddress(Alpha), config: { limit: env('HELPER_LIMIT') } },
					{ definition: Alpha, config: { limit: env('DIRECT_LIMIT') } },
					{ definition: RemoteRef, config: { token: env('REMOTE_TOKEN') } },
					{ definition: { entry: { kind: 'package-root', packageName: '@acme/lit' }, exportName: 'Lit' }, config: { key: env('LIT_KEY') } },
				],
			`,
				`
				import { definePluginRef, resolvePluginDefinitionAddress } from '@pluxel/core'
				import type { Alpha as AlphaType } from './plugin'
				import type { RemotePlugin } from '@acme/remote'
				const LocalRef = definePluginRef<AlphaType>()
				const RemoteRef = definePluginRef<RemotePlugin>()
			`,
			),
		)
		expect(facts.targets.map((t) => t.environmentName)).toEqual([
			'REF_LIMIT',
			'REF_ADDR_TOKEN',
			'CLASS_ADDR_LIMIT',
			'HELPER_LIMIT',
			'DIRECT_LIMIT',
			'REMOTE_TOKEN',
			'LIT_KEY',
		])
	})

	it('validates fromEnv/fromFile options and rejects legacy auto format and trimTrailingNewline in JSON layers', async () => {
		await expect(
			parse(
				entry(`plugins: [plugin(Alpha, { config: { limit: env('LIMIT', { format: 'auto' }) } })]`),
			),
		).rejects.toThrow('format must be "text", "json", or "binary"')
		await expect(
			parse(
				entry(
					`plugins: [plugin(Alpha, { config: fromFile('base.json', { trimTrailingNewline: true }) })]`,
				),
			),
		).rejects.toThrow('trimTrailingNewline is not allowed')
		await expect(
			parse(
				entry(
					`plugins: [plugin(Alpha, { config: { auth: { token: fromFile('/run/secret', { format: 'json', trimTrailingNewline: true }) } } })]`,
				),
			),
		).rejects.toThrow('trimTrailingNewline is not allowed')
		await expect(
			parse(
				entry(
					`plugins: [plugin(Alpha, { config: { auth: { token: fromFile('/run/secret', { format: 'text', trimTrailingNewline: true }) } } })]`,
				),
			),
		).resolves.toMatchObject({ targets: [] })
		await expect(
			parse(
				entry(`plugins: [plugin(Alpha, { config: { auth: { token: inlineSecret(undefined) } } })]`),
			),
		).rejects.toThrow('inlineSecret() requires one defined value argument')
	})

	it('rejects unbranded nodes and credentials with literal values in any configuration layer', async () => {
		await expect(parse(entry('plugins: [{ plugin: Alpha }]'))).rejects.toThrow('must use plugin()')
		await expect(
			parse(
				entry(`
			plugins: [plugin(Alpha, { config: [
				{ bots: { support: { type: 'private', token: 'SENSITIVE' } } },
				{ bots: { support: { token: inlineSecret('other') } } },
			] })],
		`),
			),
		).rejects.toThrow('Literal secret at bots.support.token is not allowed in code configuration')
		await expect(
			parse(
				entry(
					"plugins: [plugin(Alpha, { config: { auth: { token: inlineSecret('only-in-memory') } } })]",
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
		['config: Schema,', 'config: AuthConfig,', /Alpha.*must reference the same schema/],
		['config: AuthConfig }', 'config: Schema }', /Auth.*must reference the same schema/],
		[
			'static readonly [PLUXEL_SPEC] = { config: AuthConfig }',
			'',
			/Auth.*must declare static readonly \[PLUXEL_SPEC\]/,
		],
		[
			'config: Schema,\n\t\t\tparts: { auth: Auth },',
			'parts: { auth: Auth },',
			/Alpha.*must include config/,
		],
		['parts: { auth: Auth },', '', /Alpha.*missing configured PluginPart "auth"/],
		['parts: { auth: Auth },', 'parts: {},', /parts must not be empty/],
		[
			'parts: { auth: Auth },',
			'parts: { other: Auth },',
			/field "other" must name a this\.\$use\.part/,
		],
		[
			'parts: { auth: Auth },',
			'parts: { auth: Alpha },',
			/parts\.auth must reference the PluginPart/,
		],
	])(
		'checks the declaration contract when %s is replaced by %s',
		async (before, after, expected) => {
			await expect(checkContracts(schema.replace(before, after))).rejects.toThrow(expected)
		},
	)

	it('accepts omitted [PLUXEL_SPEC] when neither the owner nor any mounted Part has config', async () => {
		const code = `
			import * as core from '@pluxel/core'
			class Empty extends core.PluginPart {}
			@core.Plugin()
			export default class NoConfig extends core.BasePlugin {
				empty = this.$use.part(Empty)
			}
		`
		await expect(checkContracts(code)).resolves.toBeUndefined()
	})

	it('rejects a namespace Part argument when checking config declarations', async () => {
		await expect(checkContracts(namespacePartOwner)).rejects.toThrow(
			'Alpha.auth expects this.$use.part(PluginPartClass) with one value identifier',
		)
	})

	it('rejects a namespace Part argument when projecting application config', async () => {
		await expect(
			parse(entry("plugins: [plugin(Alpha, { config: { auth: { token: 'fixture' } } })]"), {
				'plugin.ts': namespacePartOwner,
				'part.ts': schema,
			}),
		).rejects.toThrow(
			'Alpha.auth expects this.$use.part(PluginPartClass) with one value identifier',
		)
	})

	it('follows an imported default Part to its configured descendants', async () => {
		const spec = 'static readonly [core.PLUXEL_SPEC] = { parts: { branch: Branch } }'
		const code = `
			import * as core from '@pluxel/core'
			import Branch from './part'
			@core.Plugin()
			export default class Owner extends core.BasePlugin {
				${spec}
				branch = this.$use.part(Branch)
			}
		`
		await using fixture = await createFixture({
			'part.ts': `
				import * as core from '@pluxel/core'
				import * as v from 'valibot'
				const schema = v.object({ token: core.secret(v.string()) })
				class Leaf extends core.PluginPart {
					static readonly [core.PLUXEL_SPEC] = { config: schema }
					config = this.$use.config(schema)
				}
				export default class Branch extends core.PluginPart {
					static readonly [core.PLUXEL_SPEC] = { parts: { leaf: Leaf } }
					leaf = this.$use.part(Leaf)
				}
			`,
			'plugin.ts': code,
		})
		const id = fixture.getPath('plugin.ts')
		await expect(checkContracts(code, id)).resolves.toBeUndefined()
		await expect(checkContracts(code.replace(spec, ''), id)).rejects.toThrow(
			'mounts configured PluginPart "branch"',
		)
	})
})
