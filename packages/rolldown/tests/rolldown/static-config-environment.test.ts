import { dirname, resolve } from 'node:path'
import { createFixture } from 'fs-fixture'
import { describe, expect, it } from 'vitest'
import {
	assertConfigDeclarationContracts,
	createConfigSchemaSourceResolver,
	extractConfigDeclarationFacts,
} from '../../src/rolldown/plugins/configSourcePlugin'
import { parseStaticRuntimeDeclaration } from '../../src/rolldown/plugins/staticConfigEnvironment'
import { parseStandaloneWithLang } from '../../src/rolldown/plugins/pluginUtils'

const schema = `
	import * as v from 'valibot'
	import { BasePlugin, CONFIG_SCHEMA, Plugin, PluginPart, secret } from '@pluxel/core'
	export const Schema = v.object({
		limit: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Concurrent requests.')),
		bots: v.record(v.string(), v.variant('type', [
			v.object({ type: v.literal('public'), label: v.string() }),
			v.object({ type: v.literal('private'), token: v.optional(secret(v.string())) }),
		])),
	})
	export class Auth extends PluginPart {
		readonly settings = this.configs.use(v.object({ token: secret(v.string()) }))
	}
	@Plugin({ forkable: true })
	export class Alpha extends BasePlugin {
		declare static readonly [CONFIG_SCHEMA]: typeof Schema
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
		).rejects.toThrow('LITERAL_SECRET_IN_CONFIG at bots.support.token')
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
		const ast = parseStandaloneWithLang(code, 'plugin.ts')!
		const facts = extractConfigDeclarationFacts(ast, code, 'plugin.ts', (message) => {
			throw Error(message)
		})
		await expect(
			assertConfigDeclarationContracts(facts.module, facts.declarations, resolver()),
		).rejects.toThrow(expected)
	})

	it('checks CONFIG_SCHEMA against the schema consumed by configs.use()', async () => {
		const code = schema.replace('typeof Schema', 'typeof Auth')
		const ast = parseStandaloneWithLang(code, 'plugin.ts')!
		const facts = extractConfigDeclarationFacts(ast, code, 'plugin.ts', (message) => {
			throw Error(message)
		})
		await expect(
			assertConfigDeclarationContracts(facts.module, facts.declarations, resolver()),
		).rejects.toThrow('must reference the schema passed to configs.use()')
	})
})
