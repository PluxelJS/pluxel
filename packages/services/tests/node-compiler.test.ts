import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { defineNodeModule } from '@pluxel/services/node'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { NodeArtifactCompiler } from '@pluxel/services/node/vite'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const toolchain = createRequire(require.resolve('@pluxel/rolldown/package.json'))

it('reconciles cold worker-only translations through the content-addressed candidate', async () => {
	const manifest = JSON.stringify({
		type: 'module',
		imports: {
			'#i18n': './.pluxel/i18n/index.js',
			'#i18n/messages': './.pluxel/i18n/messages.js',
		},
	})
	await using fixture = await createDiskFixture({
		'package.json': manifest,
		'project.inlang/settings.json': JSON.stringify({
			baseLocale: 'en',
			locales: ['en'],
			modules: [toolchain.resolve('@inlang/plugin-message-format')],
			'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
		}),
		'messages/en.json': '{"label":"first"}',
		'plugin.ts': 'export const plugin = true',
		'worker.ts': "import { label } from '#i18n/messages'; export default () => label()",
	})
	const host = createCoreInternalTestHost()
	const compiler = new NodeArtifactCompiler(host.ctx, { root: fixture.path, watch: false })
	const declaration = defineNodeModule(pathToFileURL(fixture.getPath('plugin.ts')), './worker.ts')
	const run = async (url: URL) => {
		const mod = await import(url.href)
		return mod.default()
	}
	const translation = fixture.getPath('messages/en.json')
	const release = Promise.withResolvers<void>()
	const started = Promise.withResolvers<void>()
	const updates: URL[] = []
	let active: URL
	try {
		const [first, second] = await Promise.all([
			compiler.watchNodeModule(
				declaration,
				async (url) => {
					started.resolve()
					await release.promise
					updates.push(url)
					active = url
				},
				(error) => {
					throw error
				},
			),
			compiler.watchNodeModule(
				declaration,
				() => {},
				(error) => {
					throw error
				},
			),
		])
		active = first.url
		expect(second.url).toEqual(active)
		expect(await run(active)).toBe('first')
		expect(compiler.tracks(translation)).toBe(true)
		expect(compiler.tracks(fixture.getPath('.pluxel/i18n/messages.js'))).toBe(false)

		await writeFile(translation, '{"label":"second"}')
		const preparing = compiler.prepareCandidate()
		expect(await run(active)).toBe('first')
		const prepared = await preparing
		expect(prepared.commit()).toBeUndefined()
		const settlement = prepared.afterCommit!()
		await started.promise
		expect(await run(active)).toBe('first')
		release.resolve()
		await settlement
		expect(await run(active)).toBe('second')
		expect(active.href).not.toBe(first.url.href)

		await writeFile(translation, '{"label":')
		await expect(compiler.prepareCandidate()).rejects.toThrow('Failed to compile')
		expect(updates).toHaveLength(1)
		expect(await run(active)).toBe('second')

		await writeFile(translation, '{"label":"recovered"}')
		const recovery = await compiler.prepareCandidate()
		recovery.commit()
		await recovery.afterCommit!()
		expect(await run(active)).toBe('recovered')
		expect(new Set([first.url, ...updates].map((url) => url.href)).size).toBe(3)
		const unchanged = await compiler.prepareCandidate()
		unchanged.commit()
		await unchanged.afterCommit!()
		expect(updates).toHaveLength(2)
		expect(await readFile(fixture.getPath('package.json'), 'utf8')).toBe(manifest)
		await Promise.all([first.dispose(), second.dispose()])
		expect(compiler.tracks(translation)).toBe(false)
	} finally {
		release.resolve()
		await compiler.dispose()
		await host.dispose()
	}
})

it('watches transitive sources on a standalone host', async () => {
	await using fixture = await createDiskFixture({
		'plugin.ts': 'export const plugin = true',
		'worker.ts': "export { value } from './value.ts'",
		'value.ts': 'export const value = 1',
	})
	const host = createCoreInternalTestHost()
	const compiler = new NodeArtifactCompiler(host.ctx, { root: fixture.path })
	const declaration = defineNodeModule(pathToFileURL(fixture.getPath('plugin.ts')), './worker.ts')
	let current: URL | undefined
	try {
		const subscription = await compiler.watchNodeModule(
			declaration,
			(url) => {
				current = url
			},
			(error) => {
				throw error
			},
		)
		const initialModule = await import(subscription.url.href)
		expect(initialModule.value).toBe(1)
		await writeFile(fixture.getPath('value.ts'), 'export const value = 2')
		await expect
			.poll(async () => {
				if (!current) return undefined
				const updatedModule = await import(current.href)
				return updatedModule.value
			})
			.toBe(2)
	} finally {
		await compiler.dispose()
		await host.dispose()
	}
})
