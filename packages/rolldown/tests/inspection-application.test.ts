import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { inspectApplicationInputs } from '../src/inspect/application'

const entry = '/example/app.ts'
const source = '/example/mail.ts'
const definition = {
	entry: { kind: 'package-root' as const, packageName: '@fixture/mail' },
	exportName: 'Mail',
}

function inspect(body: string) {
	const files = new Map([
		[
			entry,
			`
			import { defineHostApplication } from '@pluxel/host/application'
			import { plugin, fromEnv, fromFile } from '@pluxel/host/bindings'
			import { Mail } from './mail'
			export default defineHostApplication(() => ({ ${body} }))
		`,
		],
		[
			source,
			`
			import { BasePlugin, Plugin } from '@pluxel/core'
			import * as v from 'valibot'
			export const Settings = v.object({ endpoint: v.string() })
			@Plugin({ forkable: true })
			export class Mail extends BasePlugin { readonly settings = this.configs.use(Settings) }
			throw new Error('Do not execute')
		`,
		],
	])
	return inspectApplicationInputs({
		application: { root: '/example', entry, sourceSpaces: [] },
		async read(id) {
			return files.get(id)!
		},
		async resolve(path) {
			return path === './mail' ? source : undefined
		},
		definition,
		async matchesPlugin(symbol) {
			return symbol.moduleId === resolve(source) && symbol.local === 'Mail'
		},
		location(file, start, end) {
			return { file, start: { line: 1, column: start + 1 }, end: { line: 1, column: end + 1 } }
		},
	})
}

it('reports default, inherited and independent fork bindings with the original schema location', async () => {
	const section = await inspect(`plugins: [plugin(Mail, {
		config: [fromFile('mail.json'), { endpoint: fromEnv('MAIL_ENDPOINT') }],
		forks: { east: {}, west: { config: { endpoint: fromEnv('WEST_ENDPOINT') } } },
	})]`)
	expect(section.status).toBe('complete')
	if (section.status !== 'complete') throw Error('Expected complete input information')
	expect(section.value.bindings).toMatchObject([
		{
			configPath: [],
			schema: { declaration: { file: source } },
			source: { kind: 'file', path: 'mail.json' },
		},
		{ configPath: [], forkId: 'east', source: { kind: 'file' } },
		{ configPath: ['endpoint'], source: { kind: 'env', name: 'MAIL_ENDPOINT' } },
		{ configPath: ['endpoint'], forkId: 'east', source: { kind: 'env', name: 'MAIL_ENDPOINT' } },
		{ configPath: ['endpoint'], forkId: 'west', source: { kind: 'env', name: 'WEST_ENDPOINT' } },
	])
})

it('retains known sources when another declaration depends on a computed input name', async () => {
	const section = await inspect(`plugins: [plugin(Mail, {
		config: { endpoint: fromEnv('MAIL_ENDPOINT'), dynamic: fromEnv(computeName()) },
	})]`)
	expect(section).toMatchObject({
		status: 'partial',
		value: { bindings: [{ configPath: ['endpoint'] }] },
		gaps: [{ code: 'unsupported_expression' }],
	})
})
