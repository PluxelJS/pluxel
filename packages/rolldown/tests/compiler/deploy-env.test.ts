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
	import { BasePlugin, Plugin, PluginPart, secret } from '@pluxel/core'
	export const Schema = v.object({
		limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Concurrent requests.')),
		bots: v.record(v.string(), v.variant('type', [
			v.object({ type: v.literal('public'), label: v.string() }),
			v.object({ type: v.literal('private'), token: v.optional(secret(v.string())) }),
		])),
	})
	export class Auth extends PluginPart {
		declare static readonly $spec: typeof AuthConfig
		readonly settings = this.$use.config(AuthConfig)
	}
	const AuthConfig = v.object({ token: secret(v.string()) })
	@Plugin()
	export class Alpha extends BasePlugin {
		static readonly forkable = true
		declare static readonly $spec: {
			readonly config: typeof Schema
			readonly parts: { readonly auth: typeof Auth }
		}
		private readonly settings = this.$use.config(Schema)
		readonly auth = this.$use.part(Auth)
	}
	throw Error('Schema source is never evaluated')
`
const entry = (declarations: string, extraImports = '') => `
	import { defineHostApplication, fromEnv as env, fromFile, inlineSecret, plugin } from '@pluxel/host'
	import { Alpha } from './plugin'
	${extraImports}
	export default defineHostApplication(() => ({ name: 'fixture', ${declarations} }))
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
	it('follows flat plugins in all 4 forms plus factory-local fork aliases without silent fork inheritance', async () => {
		const facts = await parse(`
			import { defineHostApplication, fromEnv as env, fromFile, plugin } from '@pluxel/host'
			import { Alpha } from './plugin'
			export default defineHostApplication(() => {
				const us = Alpha.fork('us')
				return {
					name: 'fixture',
					plugins: [
						plugin(Alpha, {
							config: [fromFile('base.json'), {
								limit: env('LIMIT'),
								bots: { support: { type: 'private', token: env('BOT_TOKEN') } },
								auth: { token: fromFile('/run/secrets/auth') },
							}],
							vault: { signing: env('SIGNING_KEY') },
						}),
						Alpha.fork('empty'),
						plugin(Alpha.fork('eu'), { config: { auth: { token: env('EU_AUTH') } } }),
						plugin(us, { config: { limit: env('US_LIMIT') } }),
					],
				}
			})
		`)
		expect(facts.plugins).toMatchObject([{ local: 'Alpha' }])
		expect(
			facts.targets.map(({ environmentName, path, forkId }) => ({ environmentName, path, forkId })),
		).toEqual([
			{ environmentName: 'LIMIT', path: ['limit'], forkId: undefined },
			{ environmentName: 'BOT_TOKEN', path: ['bots', 'support', 'token'], forkId: undefined },
			{ environmentName: 'SIGNING_KEY', path: ['signing'], forkId: undefined },
			{ environmentName: 'EU_AUTH', path: ['auth', 'token'], forkId: 'eu' },
			{ environmentName: 'US_LIMIT', path: ['limit'], forkId: 'us' },
		])
		expect(facts.environmentExample).toContain(
			'# Concurrent requests.\n# Input: number (finite integer, >= 1)\n# LIMIT=',
		)
	})

	it('supports bare class plugins, const app default exports, and portable defineApplication entrypoints', async () => {
		const hostConstApp = await parse(`
			import { defineHostApplication, type HostApplicationFactory } from '@pluxel/host'
			import { Alpha } from './plugin'
			const app: HostApplicationFactory = defineHostApplication(() => ({
				name: 'const-host',
				plugins: [Alpha, Alpha.fork('east')],
			}))
			export default app
		`)
		expect(hostConstApp.name).toBe('const-host')
		expect(hostConstApp.plugins).toMatchObject([{ local: 'Alpha' }])

		for (const subpath of [
			'@pluxel/host/application',
			'@pluxel/host/embedded',
			'@pluxel/host/cloudflare',
		]) {
			const portable = await parse(`
				import { defineApplication, fromEnv, plugin } from '${subpath}'
				import { Alpha } from './plugin'
				const app = defineApplication(() => ({
					plugins: [Alpha, plugin(Alpha.fork('edge'), { config: { limit: fromEnv('EDGE_LIMIT') } })],
				}))
				export default app
			`)
			expect(portable.plugins).toMatchObject([{ local: 'Alpha' }])
			expect(portable.targets).toMatchObject([{ environmentName: 'EDGE_LIMIT', forkId: 'edge' }])
		}
	})

	it('rejects mismatched blueprint entrypoints and mutable default export bindings', async () => {
		await expect(
			parse(`
				import { defineApplication } from '@pluxel/host'
				export default defineApplication(() => ({ plugins: [] }))
			`),
		).rejects.toThrow('defineHostApplication() or defineApplication()')

		await expect(
			parse(`
				import { defineHostApplication } from '@pluxel/host/application'
				export default defineHostApplication(() => ({ plugins: [] }))
			`),
		).rejects.toThrow('defineHostApplication() or defineApplication()')

		await expect(
			parse(`
				import { defineHostApplication } from '@pluxel/host'
				let app = defineHostApplication(() => ({ plugins: [] }))
				export default app
			`),
		).rejects.toThrow('defineHostApplication() or defineApplication()')
	})

	it('resolves flat externalPlugins[].target via Ref.nodeAddress(forkId?), Descriptor/Class, .fork(), resolvePluginNodeAddress(), and literal PluginNodeAddress', async () => {
		const facts = await parse(
			entry(
				`
				plugins: [],
				externalPlugins: [
					{ target: LocalRef.nodeAddress(), config: { limit: env('REF_LIMIT') } },
					{ target: LocalRef.nodeAddress('east'), config: { auth: { token: env('REF_FORK_TOKEN') } } },
					{ target: Alpha.nodeAddress(), config: { limit: env('CLASS_ADDR_LIMIT') } },
					{ target: Alpha.fork('west'), config: { limit: env('CLASS_FORK_LIMIT') } },
					{ target: Alpha.fork('north').nodeAddress(), config: { limit: env('FORK_ADDR_LIMIT') } },
					{ target: resolvePluginNodeAddress(Alpha), config: { limit: env('HELPER_LIMIT') } },
					{ target: Alpha, config: { limit: env('DIRECT_LIMIT') } },
					{ target: RemoteRef.nodeAddress('eu'), config: { token: env('REMOTE_TOKEN') } },
					{
						target: {
							definition: { entry: { kind: 'package-root', packageName: '@acme/lit' }, exportName: 'Lit' },
							variant: 'default',
						},
						config: { key: env('LIT_KEY') },
					},
					{
						target: {
							definition: { entry: { kind: 'package-root', packageName: '@acme/lit' }, exportName: 'Lit' },
							variant: 'fork',
							forkId: 'canary',
						},
						config: { key: env('LIT_FORK_KEY') },
					},
				],
			`,
				`
				import { definePluginRef, resolvePluginNodeAddress } from '@pluxel/core'
				import type { Alpha as AlphaType } from './plugin'
				import type { RemotePlugin } from '@acme/remote'
				const LocalRef = definePluginRef<AlphaType>()
				const RemoteRef = definePluginRef<RemotePlugin>()
			`,
			),
		)
		expect(facts.targets.map((t) => ({ env: t.environmentName, forkId: t.forkId }))).toEqual([
			{ env: 'REF_LIMIT', forkId: undefined },
			{ env: 'REF_FORK_TOKEN', forkId: 'east' },
			{ env: 'CLASS_ADDR_LIMIT', forkId: undefined },
			{ env: 'CLASS_FORK_LIMIT', forkId: 'west' },
			{ env: 'FORK_ADDR_LIMIT', forkId: 'north' },
			{ env: 'HELPER_LIMIT', forkId: undefined },
			{ env: 'DIRECT_LIMIT', forkId: undefined },
			{ env: 'REMOTE_TOKEN', forkId: 'eu' },
			{ env: 'LIT_KEY', forkId: undefined },
			{ env: 'LIT_FORK_KEY', forkId: 'canary' },
		])
	})

	it('rejects legacy nested forks, legacy externalPlugins.definition, bare PluginRef target, orphan forks, and duplicate nodes', async () => {
		await expect(parse(entry(`plugins: [plugin(Alpha, { forks: { east: {} } })]`))).rejects.toThrow(
			'forks is not supported',
		)

		await expect(
			parse(entry(`plugins: [], externalPlugins: [{ definition: Alpha }]`)),
		).rejects.toThrow('definition is not supported')

		await expect(
			parse(entry(`plugins: [], externalPlugins: [{ target: Alpha, forks: { east: {} } }]`)),
		).rejects.toThrow('forks is not supported')

		await expect(
			parse(
				entry(
					`plugins: [], externalPlugins: [{ target: LocalRef, config: { limit: env('LIMIT') } }]`,
					`import { definePluginRef } from '@pluxel/core'; import type { Alpha as AlphaType } from './plugin'; const LocalRef = definePluginRef<AlphaType>()`,
				),
			),
		).rejects.toThrow('cannot pass PluginRef LocalRef directly')

		await expect(parse(entry(`plugins: [Alpha, Alpha.fork('bad/id')]`))).rejects.toThrow(
			'Plugin fork id must match',
		)

		await expect(parse(entry(`plugins: [Alpha.fork('east')]`))).rejects.toThrow(
			'without registering its default Plugin node',
		)

		await expect(parse(entry(`plugins: [Alpha, plugin(Alpha)]`))).rejects.toThrow(
			'repeats the Plugin declaration',
		)

		await expect(
			parse(entry(`plugins: [Alpha, Alpha.fork('east'), plugin(Alpha.fork('east'))]`)),
		).rejects.toThrow('repeats fork "east"')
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

	it('rejects unbranded objects and credentials with literal values in any configuration layer', async () => {
		await expect(parse(entry('plugins: [{ plugin: Alpha }]'))).rejects.toThrow(
			'must be a Plugin class, Plugin.fork(id), or plugin(target, options)',
		)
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

	it('accepts omitted $spec when checking config declaration contracts', async () => {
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
})
