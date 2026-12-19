import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFixture } from 'fs-fixture'
import { build, createServer, type Plugin } from 'vite'
import { expect, it } from 'vitest'
import { i18nVitePlugin } from '../../src/i18n/vite-plugin.ts'

const messageFormat = fileURLToPath(import.meta.resolve('@inlang/plugin-message-format'))
const imports = {
	'#i18n': './.pluxel/i18n/index.js',
	'#i18n/messages': './.pluxel/i18n/messages.js',
}

it.each([false, true])(
	'prepares and watches root types before any Vite import (broken start=%s)',
	async (broken) => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({ type: 'module', imports }),
			'project.inlang/settings.json': JSON.stringify({
				baseLocale: 'en',
				locales: ['en'],
				modules: [messageFormat],
				'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
			}),
			'messages/en.json': broken ? '{ invalid' : JSON.stringify({ greeting: 'Hi {name}' }),
		})
		const root = fixture.path
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [i18nVitePlugin()],
			optimizeDeps: { noDiscovery: true },
			server: { middlewareMode: true },
		})
		try {
			const types = resolve(root, '.pluxel/i18n/messages/_index.d.ts')
			expect(existsSync(types)).toBe(!broken)
			const messages = resolve(root, 'messages')
			await expect.poll(() => server.watcher.getWatched()[messages]).toContain('en.json')
			await writeFile(resolve(messages, 'en.json'), JSON.stringify({ farewell: 'Bye {name}' }))
			await expect.poll(() => readFile(types, 'utf8')).toContain('farewell')
			expect(await readFile(resolve(root, '.pluxel/i18n/messages/en.js'), 'utf8')).toContain('Bye')
		} finally {
			await server.close()
		}
	},
)

it('uses package-local virtual messages during Vite builds while a dev server uses the physical declarations and runtime', async () => {
	const files: Record<string, string> = {
		'package.json': '{"type":"module"}',
		'one/greeting.js': `import { m } from '#i18n/messages'; export const greeting = m.welcome({name: 'Ada'})`,
		'entry.js': `export { label as one, greeting } from './one/entry.js'; export { label as two } from './two/entry.js'`,
	}
	for (const key of ['one', 'two']) {
		files[`${key}/package.json`] = JSON.stringify({
			type: 'module',
			imports,
		})
		files[`${key}/project.inlang/settings.json`] = JSON.stringify({
			baseLocale: 'en',
			locales: ['en'],
			modules: [messageFormat],
			'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
		})
		files[`${key}/messages/en.json`] = JSON.stringify({
			label: key,
			subgroup: { text: 'nested_' + key },
			welcome: 'Hi {name}',
			unused: 'NOT_INCLUDED_' + key,
		})
		files[`${key}/entry.js`] = `import { resolveLocale } from '#i18n'
import { m } from '#i18n/messages'
export const label = m.label({}, { locale: resolveLocale('en-US') }) + '/' + m['subgroup.text']()`
	}
	files['one/entry.js'] += "\nexport { greeting } from './greeting.js'"
	files['two/types.ts'] = `import type { Locale } from '#i18n'
import { m } from '#i18n/messages'
const locale: Locale = 'en'
m.welcome({name: 'Ada'}, {locale})
m['subgroup.text']()
// @ts-expect-error missing name
m.welcome()
// @ts-expect-error missing message
m.unknown()`
	await using fixture = await createFixture(files)
	const root = fixture.path
	const makeConfig = () => ({
		root,
		configFile: false as const,
		logLevel: 'silent' as const,
		plugins: [i18nVitePlugin({ root })],
	})
	const server = await createServer({
		...makeConfig(),
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, watch: null },
	})
	try {
		const expected = { one: 'one/nested_one', two: 'two/nested_two' }
		async function runBuild() {
			const directVirtualCode: string[] = []
			const observe: Plugin = {
				name: 'observe-upstream-virtual-messages',
				generateBundle() {
					for (const name of ['one/entry.js', 'one/greeting.js']) {
						for (const id of this.getModuleInfo(resolve(root, name))?.importedIds ?? []) {
							if (id.startsWith('\0')) directVirtualCode.push(this.getModuleInfo(id)?.code ?? '')
						}
					}
				},
			}
			const config = makeConfig()
			const result = await build({
				...config,
				plugins: [...config.plugins, observe],
				build: {
					write: false,
					minify: false,
					sourcemap: true,
					lib: { entry: resolve(root, 'entry.js'), formats: ['es'] },
				},
			})
			const bundle = Array.isArray(result) ? result[0] : result
			if (!bundle || !('output' in bundle)) throw new Error('Expected an immediate Vite build')
			const chunk = bundle.output.find((file) => file.type === 'chunk' && file.isEntry)
			const map = bundle.output.find(
				(file) => file.type === 'asset' && file.fileName.endsWith('.map'),
			)
			if (chunk?.type !== 'chunk' || map?.type !== 'asset')
				throw new Error('Expected an entry chunk and sourcemap')
			expect(directVirtualCode).toEqual(
				expect.arrayContaining([
					expect.stringContaining('nested_one'),
					expect.stringContaining('Hi '),
				]),
			)
			expect(chunk.code).not.toContain('NOT_INCLUDED_')
			const source = 'data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64')
			const mod = await import(source)
			expect({ one: mod.one, two: mod.two }).toEqual(expected)
			expect(mod.greeting).toBe('Hi Ada')
			return { code: chunk.code, map: map.source }
		}
		const cold = await runBuild()
		const tsc = resolve(
			dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))),
			'bin/tsc',
		)
		execFileSync(
			process.execPath,
			[
				tsc,
				'--noEmit',
				'--strict',
				'--skipLibCheck',
				'--module',
				'ESNext',
				'--moduleResolution',
				'Bundler',
				'types.ts',
			],
			{
				cwd: resolve(root, 'two'),
				stdio: 'pipe',
			},
		)
		const live = await server.ssrLoadModule('/entry.js')
		expect({ one: live.one, two: live.two }).toEqual(expected)
		const publicOutput = resolve(root, 'one/.pluxel/i18n')
		const facade = await readFile(resolve(publicOutput, 'messages.js'), 'utf8')
		expect(await readdir(resolve(publicOutput, 'messages'))).toContain('en.js')
		const declaration = await readFile(resolve(publicOutput, 'messages.d.ts'), 'utf8')
		const [first, second] = await Promise.all([runBuild(), runBuild()])
		expect(first).toEqual(cold)
		expect(second).toEqual(cold)
		expect(await readdir(resolve(root, 'two/project.inlang'))).toEqual(['settings.json'])
		expect(await readdir(resolve(root, 'two/.pluxel'))).not.toContain('i18n-vite')
		expect(await readFile(resolve(publicOutput, 'messages.js'), 'utf8')).toBe(facade)
		expect(await readFile(resolve(publicOutput, 'messages.d.ts'), 'utf8')).toBe(declaration)
		expect(
			execFileSync(
				process.execPath,
				['--input-type=module', '-e', 'import { m } from "#i18n/messages"; console.log(m.label())'],
				{ cwd: resolve(root, 'one'), encoding: 'utf8' },
			).trim(),
		).toBe('one')
		expect(await readFile(resolve(root, 'one/package.json'), 'utf8')).toBe(
			files['one/package.json'],
		)
		await writeFile(
			resolve(root, 'one/project.inlang/paraglide.config.mjs'),
			'throw new Error("never evaluate")',
		)
		await expect(runBuild()).rejects.toThrow('Unsupported Paraglide configuration')
		await fixture.rm('one/project.inlang/paraglide.config.mjs')
		await writeFile(resolve(root, 'two/messages/en.json'), '{ invalid')
		await expect(runBuild()).rejects.toThrow('Failed to compile')
	} finally {
		await server.close()
	}
})

it.each([true, false])(
	'watches translations and rejects dangling i18n mappings (removeImport=%s)',
	async (removeImport) => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({
				type: 'module',
				imports,
			}),
			'project.inlang/settings.json': JSON.stringify({
				baseLocale: 'en',
				locales: ['en'],
				modules: [messageFormat],
				'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
			}),
			'messages/en.json': JSON.stringify({ label: 'FIRST_TRANSLATION' }),
			'entry.js': `import {m} from '#i18n/messages'; export const label = m.label()`,
		})
		const root = fixture.path
		const watcher = await build({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [i18nVitePlugin({ root })],
			build: {
				watch: {},
				rolldownOptions: { experimental: { incrementalBuild: true } },
				minify: false,
				lib: { entry: resolve(root, 'entry.js'), formats: ['es'], fileName: 'entry' },
			},
		})
		if (!('on' in watcher)) throw new Error('Expected the Vite build watcher')
		let next = Promise.withResolvers<void>()
		watcher.on('event', (event) => {
			if (event.code === 'ERROR') next.reject(event.error)
			if (event.code === 'END') next.resolve()
		})
		try {
			await next.promise
			const artifact = resolve(root, 'dist/entry.js')
			expect(await readFile(artifact, 'utf8')).toContain('FIRST_TRANSLATION')
			next = Promise.withResolvers<void>()
			await writeFile(
				resolve(root, 'messages/en.json'),
				JSON.stringify({ label: 'SECOND_TRANSLATION' }),
			)
			await next.promise
			const code = await readFile(artifact, 'utf8')
			expect(code).toContain('SECOND_TRANSLATION')
			expect(code).not.toContain('FIRST_TRANSLATION')
			if (removeImport) {
				next = Promise.withResolvers<void>()
				await writeFile(resolve(root, 'entry.js'), "export const label = 'NO_CATALOG'")
				await next.promise
			}
			next = Promise.withResolvers<void>()
			const result = next.promise.then(
				async () => ({ ok: true, detail: await readFile(artifact, 'utf8') }),
				(error: Error) => ({ ok: false, detail: error.message }),
			)
			await fixture.rm('project.inlang')
			expect(await result).toEqual({
				ok: false,
				detail: expect.stringContaining(resolve(root, 'project.inlang/settings.json')),
			})
		} finally {
			await watcher.close()
		}
	},
)

it('tree-shakes unused messages in Vite builds when using text(m.used)', async () => {
	await using fixture = await createFixture({
		'package.json': JSON.stringify({
			type: 'module',
			imports,
		}),
		'project.inlang/settings.json': JSON.stringify({
			baseLocale: 'zh-CN',
			locales: ['zh-CN', 'en'],
			modules: [messageFormat],
			'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
		}),
		'messages/en.json': JSON.stringify({
			used: 'Remove glossary entries',
			unused: 'UNUSED_VITE_TEXT_EN',
		}),
		'messages/zh-CN.json': JSON.stringify({
			used: '删除术语',
			unused: 'UNUSED_VITE_TEXT_ZH',
		}),
		'entry.js': [
			"import { text } from '#i18n'",
			"import { m } from '#i18n/messages'",
			'export const title = text(m.used)',
		].join('\n'),
	})
	const root = fixture.path
	const result = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		plugins: [i18nVitePlugin({ root })],
		build: {
			write: false,
			minify: false,
			lib: { entry: resolve(root, 'entry.js'), formats: ['es'] },
		},
	})
	const bundle = Array.isArray(result) ? result[0] : result
	if (!bundle || !('output' in bundle)) throw new Error('Expected an immediate Vite build')
	const chunk = bundle.output.find((file) => file.type === 'chunk' && file.isEntry)
	if (chunk?.type !== 'chunk') throw new Error('Expected an entry chunk')
	expect(chunk.code).toContain('Remove glossary entries')
	expect(chunk.code).toContain('删除术语')
	expect(chunk.code).not.toContain('UNUSED_VITE_TEXT_')
	const mod = await import(
		'data:text/javascript;base64,' + Buffer.from(chunk.code).toString('base64')
	)
	expect(mod.title('en')).toBe('Remove glossary entries')
	expect(mod.title('en-GB')).toBe('Remove glossary entries')
	expect(mod.title('zh-CN')).toBe('删除术语')
	expect(mod.title()).toBe('删除术语')
})
