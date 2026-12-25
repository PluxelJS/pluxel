import { createHash } from 'node:crypto'
import { readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { BasePlugin, Plugin } from '@pluxel/core'
import { defineNodeModule, nodeModules } from '@pluxel/services/node'
import {
	Workers,
	defineWorkerTask,
	workers,
	type WorkerTaskDeclaration,
} from '@pluxel/services/workers'
import { createTestHost } from '@pluxel/test'
import { NodeArtifactCompiler } from '@pluxel/services/node/vite'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { createDiskFixture } from '@pluxel/test/fixtures'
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
	const declaration = defineNodeModule({
		moduleUrl: pathToFileURL(fixture.getPath('plugin.ts')),
		entry: './worker.ts',
	})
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
	const declaration = defineNodeModule({
		moduleUrl: pathToFileURL(fixture.getPath('plugin.ts')),
		entry: './worker.ts',
	})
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

const artifactKey = 'node-a111111111111111'
const artifactFile = `dist/artifacts/node/${artifactKey}.mjs`
const inventoryFile = 'dist/artifacts/node/pluxel-node-artifacts.json'
const workerCode = 'export default value => value * 3'

function packagedWorker(name: string) {
	return {
		'package.json': JSON.stringify({ name, pluxel: { nodeArtifacts: true, artifactRoot: 'dist' } }),
		'dist/index.mjs': 'export const plugin = true',
		[artifactFile]: workerCode,
		[inventoryFile]: JSON.stringify({
			version: 1,
			artifacts: [
				{
					key: artifactKey,
					file: `${artifactKey}.mjs`,
					sha256: createHash('sha256').update(workerCode).digest('hex'),
				},
			],
		}),
	}
}

@Plugin()
class MixedWorkerConsumer extends BasePlugin {
	run(task: WorkerTaskDeclaration<number, number>) {
		return this.ctx.service(Workers).run(task, 7)
	}
}

it('executes package and source tasks in one test host without a global artifact root', async () => {
	const owner = MixedWorkerConsumer.definitionAddress().entry
	const name = owner.kind === 'source-entry' ? 'fixture-worker' : owner.packageName
	await using fixture = await createDiskFixture({
		...packagedWorker(name),
		'src/index.ts': 'export const plugin = true',
		'src/worker.ts': 'export default (value: number) => value * 2',
	})
	const local = defineWorkerTask<number, number>({
		moduleUrl: pathToFileURL(fixture.getPath('src/index.ts')),
		entry: './worker.ts',
	})
	// A production declaration carries the compiler's key and no longer ships ./worker.ts.
	const packaged = Reflect.apply(defineWorkerTask, undefined, [
		{ moduleUrl: pathToFileURL(fixture.getPath('dist/index.mjs')), entry: './worker.ts' },
		artifactKey,
	]) as typeof local
	await using host = await createTestHost({
		services: [nodeModules(), workers({ maxThreads: 1 })],
	})
	const consumer = await host.start(MixedWorkerConsumer)
	await expect(Promise.all([consumer.run(local), consumer.run(packaged)])).resolves.toEqual([
		14, 21,
	])
	await expect(consumer.run(packaged)).resolves.toBe(21)
})

it('keeps packaged tasks out of source HMR and fails closed on stale inventories', async () => {
	await using fixture = await createDiskFixture({
		...packagedWorker('fixture-worker'),
		'dist/worker.ts': 'export default () => "wrong source"',
		'other.mjs': workerCode,
	})
	const host = createCoreInternalTestHost()
	const compiler = new NodeArtifactCompiler(host.ctx, { root: fixture.path, watch: false })
	const bind = (key = artifactKey, owner = 'fixture-worker') => {
		const declaration = Reflect.apply(defineNodeModule, undefined, [
			{ moduleUrl: pathToFileURL(fixture.getPath('dist/index.mjs')), entry: './worker.ts' },
			key,
		]) as ReturnType<typeof defineNodeModule>
		return compiler.watchNodeModule(
			declaration,
			() => {},
			() => {},
			owner,
		)
	}
	try {
		const [a, b] = await Promise.all([bind(), bind()])
		expect(a.url).toEqual(pathToFileURL(fixture.getPath(artifactFile)))
		expect(b.url).toEqual(a.url)
		expect(compiler.tracks(fixture.getPath('dist/worker.ts'))).toBe(false)
		expect(compiler.tracks(fixture.getPath(artifactFile))).toBe(false)
		await expect(bind(artifactKey, 'other-package')).rejects.toThrow('expected other-package')
		const nested = fixture.getPath('dist/artifacts/node/package.json')
		await writeFile(nested, JSON.stringify({ name: 'nested-owner' }))
		await expect(bind()).rejects.toThrow('belongs to a different package')
		await rm(nested)
		await expect(bind('node-b222222222222222')).rejects.toThrow('missing packaged Node artifact')
		await expect(bind('../../other')).rejects.toThrow('missing packaged Node artifact')
		await writeFile(fixture.getPath(artifactFile), 'export default 0')
		const candidate = await compiler.prepareCandidate()
		candidate.commit()
		await candidate.afterCommit()
		await Promise.all([a.dispose(), b.dispose()])
		await expect(bind()).rejects.toThrow('digest mismatch')
		await rm(fixture.getPath(artifactFile))
		await symlink(fixture.getPath('other.mjs'), fixture.getPath(artifactFile))
		await expect(bind()).rejects.toThrow('artifact escapes its owner')
		await rm(fixture.getPath(inventoryFile))
		await expect(bind()).rejects.toMatchObject({ code: 'ENOENT' })
		await writeFile(fixture.getPath('package.json'), JSON.stringify({ name: 'fixture-worker' }))
		await expect(bind()).rejects.toThrow('requires a package with nodeArtifacts')
	} finally {
		await compiler.dispose()
		await host.dispose()
	}
})
