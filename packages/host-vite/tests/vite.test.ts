import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ConcretePluginDefinitionDeclaration } from '@pluxel/core/internal'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { describe, expect, it, vi } from 'vitest'
import {
	build,
	createServer,
	createRunnableDevEnvironment,
	type RunnableDevEnvironment,
	type InlineConfig,
	type ViteDevServer,
} from 'vite'
import { createHostVitePipeline } from '@pluxel/rolldown/internal/vite'

import { hostVite, hostViteSingletons } from '../src/index'
import { closeHostViteSession } from '../src/internal'
import { invalidateHostChangedModules } from '../src/invalidation'
import { createHostModuleClassifier } from '../src/host-modules'
import { PRODUCTION_SESSION_PLUGIN } from '../src/profile'
import {
	hostEnvironment,
	HOST_VITE_ENVIRONMENT,
	getHostModuleRunner,
	importHostModule,
	invalidateHostModule,
	invalidateHostModuleGraphFiles,
	isHostNativeModule,
} from '../src/environment'

function createTestViteServer(config: InlineConfig): Promise<ViteDevServer> {
	return createServer({
		logLevel: 'silent',
		server: { middlewareMode: true },
		appType: 'custom',
		optimizeDeps: { noDiscovery: true, include: [] },
		...config,
		plugins: [hostEnvironment(), ...(config.plugins ?? [])],
	})
}

async function withTestViteServer<T>(
	config: InlineConfig,
	run: (server: ViteDevServer) => Promise<T>,
): Promise<T> {
	const server = await createTestViteServer(config)
	try {
		return await run(server)
	} finally {
		await server.close()
	}
}

function hostSourcePlugins(packageMode: 'development' | 'distribution' = 'development') {
	return [
		...(packageMode === 'distribution' ? [{ name: PRODUCTION_SESSION_PLUGIN }] : []),
		...createHostVitePipeline({ environment: HOST_VITE_ENVIRONMENT }).plugins,
	]
}

describe('host-vite Vite plugin stack', () => {
	it('does not acknowledge a dependency edit just because another Vite request loaded its bytes', async () => {
		const app = `import { version } from './dependency.ts'
export default startup => ({ plugins: [], prepare(){ startup.bindings.capture(version) } })`
		await using fixture = await createDiskFixture({
			'app.ts': app,
			'dependency.ts': 'export const version = 1',
		})
		const dependency = fixture.getPath('dependency.ts')
		const versions: number[] = []
		const loaded: string[] = []
		const releaseNotification = Promise.withResolvers<void>()
		const server = await createServer({
			root: fixture.path,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, watch: null },
			plugins: [
				...hostVite({
					entry: 'app.ts',
					bindings: {
						capture(version: number) {
							versions.push(version)
						},
					},
				}),
				{
					name: 'test:observe-source',
					async watchChange(file) {
						if (file !== dependency) return
						const result =
							await server.environments[HOST_VITE_ENVIRONMENT].transformRequest(
								'/dependency.ts?raw',
							)
						loaded.push(result?.code ?? '')
						await releaseNotification.promise
					},
				},
			],
		})
		try {
			expect(versions).toEqual([1])
			await writeFile(dependency, 'export const version = 2')
			await expect.poll(() => loaded.at(-1)).toContain('version = 2')
			// The application still imports the original namespace while the dependency
			// notification waits. This update must keep its original digest as well.
			await writeFile(fixture.getPath('app.ts'), app + '\n// unrelated update')
			await expect.poll(() => versions).toEqual([1, 1])
			releaseNotification.resolve()
			await expect.poll(() => versions).toEqual([1, 1, 2])
		} finally {
			releaseNotification.resolve()
			await server.close()
		}
	})

	it('rechecks dependencies released by application replacement or candidate rejection', async () => {
		const imported = `import { version } from './dependency.ts'
import { shared } from './shared.ts'
export default startup => ({ plugins: [], prepare(){ startup.bindings.capture(shared, version) } })`
		await using fixture = await createDiskFixture({
			'app.ts': imported,
			'dependency.ts': 'export const version = 1',
			'shared.ts': 'export const shared = {}',
		})
		const app = fixture.getPath('app.ts')
		const versions: number[] = []
		const identities = new Set<object>()
		const updates: { outcome: string; error: unknown }[] = []
		const server = await createServer({
			root: fixture.path,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, watch: null },
			plugins: hostVite({
				entry: 'app.ts',
				bindings: {
					capture(shared: object, version: number) {
						identities.add(shared)
						versions.push(version)
					},
				},
				onUpdateSettled(update) {
					updates.push(update)
				},
			}),
		})
		try {
			expect(updates.at(-1)).toMatchObject({ outcome: 'applied' })
			await writeFile(app, "import './shared.ts'; export default () => ({ plugins: [] })")
			await expect.poll(() => updates.length).toBeGreaterThanOrEqual(2)
			expect(updates.at(-1)).toMatchObject({ outcome: 'applied', error: null })
			await writeFile(fixture.getPath('dependency.ts'), 'export const version = 2')
			await writeFile(app, imported + '\nthrow Error("rejected " + version)')
			await expect.poll(() => updates.length).toBeGreaterThanOrEqual(3)
			expect(updates.at(-1)).toMatchObject({
				outcome: 'retained-previous',
				error: { message: 'rejected 2' },
			})
			await writeFile(fixture.getPath('dependency.ts'), 'export const version = 3')
			await writeFile(app, imported)
			await expect.poll(() => updates.length).toBeGreaterThanOrEqual(4)
			expect(updates.at(-1)).toMatchObject({ outcome: 'applied', error: null })
			expect(versions).toEqual([1, 3])
			expect(identities.size).toBe(1)
		} finally {
			await server.close()
		}
	})

	it('reevaluates static importers without discarding their transforms and always transforms direct roots', async () => {
		await using fixture = await createDiskFixture({
			'entry.ts': "import { message } from './middle'; export const value = { message }",
			'middle.ts': "import { name } from './leaf'; export const message = 'hello ' + name",
			'leaf.ts': "export const name = 'one'",
		})
		const entry = fixture.getPath('entry.ts')
		const middle = fixture.getPath('middle.ts')
		const leaf = fixture.getPath('leaf.ts')
		const files = new Set([entry, middle, leaf])
		const transforms: string[] = []
		await withTestViteServer(
			{
				root: fixture.path,
				server: { middlewareMode: true, watch: null },
				plugins: [
					...hostSourcePlugins(),
					{
						name: 'test:record-transforms',
						transform(_code, id) {
							if (files.has(id)) transforms.push(id)
						},
					},
				],
			},
			async (server) => {
				const load = () => importHostModule<{ value: { message: string } }>(server, entry)
				const update = async (changed: string[], recovery?: 'resolution' | 'candidate') => {
					transforms.length = 0
					invalidateHostChangedModules({
						server,
						changes: changed.map((file) => ({ file, type: 'update', allowMissing: false })),
						applicationFiles: files,
						recoverMissingImports: recovery === 'resolution',
						recovering: recovery === 'candidate',
					})
					const { value } = await load()
					return value
				}
				const { value: initial } = await load()
				expect(initial.message).toBe('hello one')
				await writeFile(leaf, "export const name = 'two'")
				const next = await update([leaf])
				expect(next.message).toBe('hello two')
				expect(next).not.toBe(initial)
				expect(transforms).toEqual([leaf])
				await writeFile(leaf, "export const name = 'three'")
				await writeFile(
					middle,
					"import { name } from './leaf'; export const message = 'bye ' + name",
				)
				expect(await update([leaf, middle])).toEqual({ message: 'bye three' })
				expect(transforms.sort()).toEqual([middle, leaf].sort())
				await update([leaf], 'candidate')
				expect(transforms.sort()).toEqual([...files].sort())
				await update([leaf], 'resolution')
				expect(transforms.sort()).toEqual([...files].sort())

				// New source can opt a formerly local module back into cross-file checks.
				await writeFile(
					middle,
					"import { name } from './leaf'; export const message = { $use: name }.$use",
				)
				await update([middle])
				await writeFile(leaf, "export const name = 'four'")
				expect(await update([leaf])).toEqual({ message: 'four' })
				expect(transforms.sort()).toEqual([middle, leaf].sort())
			},
		)
	})

	it('reuses Vite canonical filesystem URLs while rechecking their module format', async () => {
		await using fixture = await createDiskFixture({
			'web/entry.ts': "export { value } from '../shared.js'",
			'shared.js': "export const value = { version: 'esm' }",
			'package.json': '{"type":"commonjs"}',
		})
		const entry = fixture.getPath('web/entry.ts')
		const shared = fixture.getPath('shared.js')
		const resolutions: string[] = []
		await withTestViteServer(
			{
				root: fixture.getPath('web'),
				server: { middlewareMode: true, watch: null },
				plugins: [
					{
						name: 'test:resolve',
						enforce: 'pre',
						resolveId(source) {
							if (source.startsWith('/@fs/')) resolutions.push(source)
							return null
						},
					},
				],
			},
			async (server) => {
				const load = () => importHostModule<{ value: { version: string } }>(server, entry)
				const first = await load()
				expect(first.value.version).toBe('esm')
				const graph = server.environments[HOST_VITE_ENVIRONMENT].moduleGraph
				const url = graph.getModuleById(shared)?.url
				expect(url).toMatch(/^\/@fs\//)
				resolutions.length = 0
				invalidateHostModule(server, entry)
				const retained = await load()
				expect(retained.value).toBe(first.value)
				expect(resolutions).not.toContain(url)
				await writeFile(shared, "exports.value = {version: 'commonjs'}")
				invalidateHostChangedModules({
					server,
					changes: [{ file: shared, type: 'update', allowMissing: false }],
					applicationFiles: new Set([entry, shared]),
					recoverMissingImports: false,
				})
				const updated = await load()
				expect(updated.value.version).toBe('commonjs')
			},
		)
	})

	it('builds a client app using a config that also registers a development Host', async () => {
		await using fixture = await createDiskFixture({
			'index.html': '<script type="module" src="/entry.ts"></script>',
			'entry.ts': "document.title = 'built client'",
		})
		await expect(
			build({
				root: fixture.path,
				configFile: false,
				logLevel: 'silent',
				plugins: hostVite({ entry: './host.ts' }),
				build: { write: false },
			}),
		).resolves.toBeDefined()
	})

	it('rejects unknown Host options and invalid controls modes rather than silently ignoring them', () => {
		const options = { entry: 'app.ts', devConsol: true } as unknown as Parameters<
			typeof hostVite
		>[0]
		expect(() => hostVite(options)).toThrow('[host-vite] unsupported devConsol')
		expect(() => hostVite({ entry: 'app.ts', onUpdateSettled: null as never })).toThrow(
			'[host-vite] onUpdateSettled must be a function',
		)
		expect(() => hostVite({ entry: 'app.ts', controls: true as never })).toThrow(
			"[host-vite] controls must be 'on-demand' or 'eager'",
		)
		expect(() => hostVite({ entry: 'app.ts', controls: false as never })).toThrow(
			"[host-vite] controls must be 'on-demand' or 'eager'",
		)
		expect(() => hostVite({ entry: 'app.ts', controls: 'off' as never })).toThrow(
			"[host-vite] controls must be 'on-demand' or 'eager'",
		)
		expect(() => hostVite({ entry: 'app.ts', controls: 'on-demand' })).not.toThrow()
		expect(() => hostVite({ entry: 'app.ts', controls: 'eager' })).not.toThrow()
		expect(() => hostViteSingletons({ packages: ['@acme/services'] } as never)).toThrow(
			'[host-vite] unsupported packages',
		)
		expect(() => hostViteSingletons({ unknownOption: true } as never)).toThrow(
			'[host-vite] unsupported unknownOption',
		)
		expect(() => hostViteSingletons([] as never)).toThrow(
			'[host-vite] singletons options must be a plain object',
		)
	})

	it.each(['resolve', 'reject'] as const)(
		'drains in-flight asynchronous onUpdateSettled callbacks on close() when the observer will %s',
		async (outcome) => {
			await using fixture = await createDiskFixture({
				'app.ts': "export default () => ({ plugins: [], document: 'session' })\n",
			})
			const observerEntered = Promise.withResolvers<void>()
			const releaseObserver = Promise.withResolvers<void>()
			let observerCompleted = false
			const errors: string[] = []
			const server = await createServer({
				root: fixture.path,
				configFile: false,
				server: { middlewareMode: true, watch: null },
				customLogger: {
					hasWarned: false,
					info() {},
					warn() {},
					warnOnce() {},
					clearScreen() {},
					hasErrorLogged: () => false,
					error(message) {
						errors.push(message)
					},
				},
				plugins: hostVite({
					entry: 'app.ts',
					async onUpdateSettled() {
						observerEntered.resolve()
						await releaseObserver.promise
						observerCompleted = true
						if (outcome === 'reject') throw new Error('OBSERVER_CLOSE_FAILURE')
					},
				}),
			})
			try {
				await observerEntered.promise
				let sessionClosed = false
				const closing = closeHostViteSession(server)!.then((): void => {
					sessionClosed = true
					return undefined
				})
				await new Promise<void>((resolveTick) => setImmediate(resolveTick))
				expect(sessionClosed).toBe(false)
				expect(observerCompleted).toBe(false)
				releaseObserver.resolve()
				await closing
				expect(observerCompleted).toBe(true)
				expect(sessionClosed).toBe(true)
				expect(errors.some((message) => message.includes('OBSERVER_CLOSE_FAILURE'))).toBe(
					outcome === 'reject',
				)
				expect(errors).toHaveLength(outcome === 'reject' ? 1 : 0)
			} finally {
				releaseObserver.resolve()
				await server.close()
			}
		},
	)

	it('pins selected service entries to their native application installation', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		await writePackage(
			root,
			'@acme/services',
			{
				name: '@acme/services',
				version: '1.0.0',
				type: 'module',
				exports: {
					'./commands': './index.js',
					'./fs': './index.js',
					'./vault': './index.js',
					'./internal/security': './index.js',
				},
			},
			'export const token = {}; export default token\n',
		)
		const modulePath = join(root, 'entry.ts')
		await writeFile(modulePath, "export { token } from '@acme/services/vault'\n")
		const native = await import(
			/* @vite-ignore */ pathToFileURL(join(root, 'node_modules/@acme/services/index.js')).href
		)
		await withTestViteServer(
			{
				root,
				plugins: [
					{
						name: 'test:early-host-singleton-consumer',
						enforce: 'pre',
						async configureServer(server) {
							const mod = await getHostModuleRunner(server).import<{ token: object }>(modulePath)
							expect(mod.token).toBe(native.token)
						},
					},
					hostViteSingletons({ sharedPackages: ['@acme/services'] }),
				],
			},
			async (server) => {
				const first = await importHostModule<{ token: object }>(server, modulePath)
				expect(first.token).toBe(native.token)
				for (const source of [
					'@acme/services/commands',
					'@acme/services/fs',
					'@acme/services/vault',
					'@acme/services/internal/security',
				]) {
					const result = await server.environments[HOST_VITE_ENVIRONMENT].pluginContainer.resolveId(
						source,
						modulePath,
					)
					expect(result).toMatchObject({ external: true })
				}
			},
		)
	})

	it('fixes shared package selection before callers mutate the declaration', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		for (const name of ['fixture-shared', 'fixture-unselected'])
			await writePackage(
				root,
				name,
				{ name, version: '1.0.0', type: 'module', exports: './index.js', pluxel: {} },
				'export const token = {}',
			)
		const sharedPackages = ['fixture-shared']
		const singletons = hostViteSingletons({ sharedPackages })
		sharedPackages.length = 0
		const entry = join(root, 'entry.ts')
		const lateEntry = join(root, 'late.ts')
		await writeFile(entry, "export { token } from 'fixture-shared'")
		await writeFile(lateEntry, "export { token } from 'fixture-unselected'")
		const sharedNative = await import(
			/* @vite-ignore */ pathToFileURL(join(root, 'node_modules/fixture-shared/index.js')).href
		)
		const unselectedNative = await import(
			/* @vite-ignore */ pathToFileURL(join(root, 'node_modules/fixture-unselected/index.js')).href
		)
		await withTestViteServer(
			{
				root,
				environments: { [HOST_VITE_ENVIRONMENT]: { resolve: { noExternal: true } } },
				plugins: [singletons],
			},
			async (server) => {
				const shared = await importHostModule<{ token: object }>(server, entry)
				expect(shared.token).toBe(sharedNative.token)
				sharedPackages.push('fixture-unselected')
				const unselected = await importHostModule<{ token: object }>(server, lateEntry)
				expect(unselected.token).not.toBe(unselectedNative.token)
			},
		)
	})

	it('preprocesses distribution ESM packages inside the real Vite module graph', async () => {
		await using fixture = await createDiskFixture({}, { tempDir: process.cwd() })
		const root = fixture.path
		const modulePath = join(root, 'plugin.ts')
		await writePackage(
			root,
			'fixture-distribution',
			{
				name: 'fixture-distribution',
				type: 'module',
				exports: { '@pluxel/source': './source.js', default: './index.js' },
			},
			"export const selected = 'distribution'\n",
		)
		await writeFile(
			join(root, 'node_modules/fixture-distribution/source.js'),
			"export const selected = 'source'\n",
		)
		await writeFile(
			modulePath,
			[
				"export { selected } from 'fixture-distribution'",
				'// #define PLUXEL_PIPELINE',
				'',
				'// #if PLUXEL_PIPELINE',
				"export const branch = 'included'",
				'// #else',
				"export const branch = 'excluded'",
				'// #endif',
				'',
			].join('\n'),
		)

		await withTestViteServer(
			{
				root,
				plugins: hostSourcePlugins('distribution'),
			},
			async (server) => {
				const mod = await importHostModule<{ branch: string; selected: string }>(server, modulePath)
				expect(mod.branch).toBe('included')
				expect(mod.selected).toBe('distribution')
				expect(
					server.environments[HOST_VITE_ENVIRONMENT]!.moduleGraph.getModuleById(
						join(root, 'node_modules/fixture-distribution/index.js'),
					),
				).toBeDefined()
			},
		)
	})

	it('uses Node conditions for external packages in the real Vite runner', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const entryPath = join(root, 'entry.ts')
		await writePackage(root, 'fixture-bundler-condition', {
			name: 'fixture-bundler-condition',
			type: 'module',
			exports: { module: './bundler.js', default: './node.cjs' },
		})
		await Promise.all([
			writeFile(
				join(root, 'node_modules', 'fixture-bundler-condition', 'bundler.js'),
				"import './missing-extension'\nexport default 'bundler'\n",
			),
			writeFile(
				join(root, 'node_modules', 'fixture-bundler-condition', 'node.cjs'),
				"module.exports = 'node'\n",
			),
			writeFile(
				entryPath,
				"import selected from 'fixture-bundler-condition'\nexport { selected }\n",
			),
		])

		await withTestViteServer(
			{
				root,
				environments: {
					[HOST_VITE_ENVIRONMENT]: { resolve: { external: ['fixture-bundler-condition'] } },
				},
				plugins: [...hostSourcePlugins()],
			},
			async (server) => {
				const mod = await importHostModule<{ selected: string }>(server, entryPath)
				expect(mod.selected).toBe('node')
			},
		)
	})

	it('classifies CommonJS, native, and pure third-party ESM packages for Node externalization', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const legacyEsmRoot = join(root, 'node_modules', 'fixture-legacy-esm')
		const workspacePkg = join(root, 'workspace-pkg')
		await Promise.all([
			writePackage(
				root,
				'fixture-commonjs',
				{ type: 'commonjs', main: './index.js' },
				'module.exports = true\n',
			),
			writePackage(root, 'fixture-misleading-module', { main: './index.js', module: './index.js' }),
			writePackage(root, 'fixture-native', { type: 'module', napi: { name: 'fixture-native' } }),
			writePackage(root, 'fixture-esm', {
				name: 'fixture-esm',
				type: 'module',
				main: './index.js',
			}),
			writePackage(root, 'fixture-pluxel', {
				name: 'fixture-pluxel',
				type: 'module',
				main: './index.js',
				pluxel: {},
			}),
			writePackage(root, 'fixture-pluxel-dep', {
				name: 'fixture-pluxel-dep',
				type: 'module',
				main: './index.js',
				dependencies: { '@pluxel/core': '^1.0.0' },
			}),
			writePackage(root, 'fixture-transitive-protected', {
				name: 'fixture-transitive-protected',
				type: 'module',
				main: './index.js',
				dependencies: { 'fixture-protected-leaf': '^1.0.0' },
			}),
			writePackage(root, 'fixture-protected-leaf', {
				name: 'fixture-protected-leaf',
				type: 'module',
				main: './index.js',
				peerDependencies: { 'fixture-singleton': '^1.0.0' },
			}),
			writePackage(root, 'fixture-bundler-export', {
				name: 'fixture-bundler-export',
				type: 'module',
				exports: { module: './index.js', default: './index.js' },
			}),
			writePackage(
				root,
				'fixture-undeclared-abi',
				{ name: 'fixture-undeclared-abi', type: 'module', exports: './index.js' },
				"import { __setPluginDefinition } from '@pluxel/core/toolchain'\nexport const x = __setPluginDefinition\n",
			),
			writePackage(
				root,
				'fixture-undeclared-singleton-import',
				{ name: 'fixture-undeclared-singleton-import', type: 'module', exports: './index.js' },
				"export { token } from 'fixture-singleton'\n",
			),
			writePackage(root, 'fixture-legacy-esm', {
				type: 'commonjs',
				main: './build/src/index.js',
				module: './build/esm/index.js',
			}),
			mkdir(workspacePkg, { recursive: true }).then(() =>
				Promise.all([
					writeFile(
						join(workspacePkg, 'package.json'),
						JSON.stringify({ name: 'workspace-pkg', type: 'module', main: './index.js' }),
					),
					writeFile(join(workspacePkg, 'index.js'), 'export default true\n'),
				]),
			),
			mkdir(join(legacyEsmRoot, 'build', 'src'), { recursive: true }).then(() =>
				writeFile(join(legacyEsmRoot, 'build', 'src', 'index.js'), 'module.exports = true\n'),
			),
			mkdir(join(legacyEsmRoot, 'build', 'esm'), { recursive: true }).then(() =>
				Promise.all([
					writeFile(join(legacyEsmRoot, 'build', 'esm', 'index.js'), 'export default true\n'),
					writeFile(join(legacyEsmRoot, 'build', 'esm', 'internal.js'), 'export default true\n'),
					writeFile(join(legacyEsmRoot, 'build', 'esm', 'compat.cjs'), 'module.exports = true\n'),
				]),
			),
		])
		await symlink(workspacePkg, join(root, 'node_modules', 'workspace-pkg'), 'dir')
		await writeFile(
			join(root, 'node_modules', 'fixture-misleading-module', 'index.js'),
			'exports.value = true\n',
		)
		const classifier = createHostModuleClassifier({
			protectedPackages: new Set(['fixture-singleton']),
		})
		expect(
			await Promise.all([
				classifier.classifyFile(join(root, 'node_modules/fixture-commonjs/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-misleading-module/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-native/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-esm/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-pluxel/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-pluxel-dep/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-transitive-protected/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-bundler-export/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-undeclared-abi/index.js')),
				classifier.classifyFile(
					join(root, 'node_modules/fixture-undeclared-singleton-import/index.js'),
				),
				classifier.classifyFile(join(root, 'node_modules/workspace-pkg/index.js')),
				classifier.classifyFile(join(root, 'node_modules/fixture-esm/package.json')),
				classifier.classifyFile(join(legacyEsmRoot, 'build/esm/index.js')),
			]),
		).toEqual([
			expect.objectContaining({ format: 'commonjs', reason: 'commonjs' }),
			expect.objectContaining({ format: 'commonjs', reason: 'commonjs' }),
			expect.objectContaining({ reason: 'native' }),
			expect.objectContaining({ format: 'module', reason: 'third-party' }),
			null,
			null,
			null,
			null,
			null,
			null,
			null,
			null,
			null,
		])
		expect(
			await classifier.classifyFile(join(legacyEsmRoot, 'build', 'esm', 'internal.js')),
		).toBeNull()
		expect(
			await classifier.classifyFile(join(legacyEsmRoot, 'build', 'esm', 'compat.cjs')),
		).toEqual(expect.objectContaining({ format: 'commonjs', reason: 'commonjs' }))
		expect(await classifier.classifyFile(join(legacyEsmRoot, 'build', 'src', 'index.js'))).toEqual(
			expect.objectContaining({ format: 'commonjs', reason: 'commonjs' }),
		)
	})

	it('rejects a broken nearest package manifest instead of inheriting the parent type', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const packageRoot = join(root, 'node_modules', 'fixture-broken')
		await mkdir(packageRoot, { recursive: true })
		await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
		await writeFile(join(packageRoot, 'package.json'), '{broken')
		const entry = join(packageRoot, 'index.js')
		await writeFile(entry, 'module.exports = true\n')
		await expect(createHostModuleClassifier().classifyFile(entry)).rejects.toThrow(
			join(packageRoot, 'package.json'),
		)
	})

	it('follows pnpm canonical dependency roots, transitive peers, and node_modules boundaries', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', napi: true }))
		const pnpmRoot = join(root, 'node_modules', '.pnpm')
		const outerStore = join(pnpmRoot, 'outer@1.0.0', 'node_modules', 'outer')
		const midStore = join(pnpmRoot, 'mid@1.0.0', 'node_modules', 'mid')
		const leafStore = join(pnpmRoot, 'leaf@1.0.0', 'node_modules', 'leaf')
		const workspacePeer = join(root, 'packages', 'workspace-peer')
		const peerConsumer = join(root, 'node_modules', 'peer-consumer')
		const manifestless = join(root, 'node_modules', 'manifestless')
		await Promise.all([
			mkdir(outerStore, { recursive: true }),
			mkdir(midStore, { recursive: true }),
			mkdir(leafStore, { recursive: true }),
			mkdir(workspacePeer, { recursive: true }),
			mkdir(peerConsumer, { recursive: true }),
			mkdir(manifestless, { recursive: true }),
		])
		await Promise.all([
			writeFile(
				join(outerStore, 'package.json'),
				JSON.stringify({ name: 'outer', type: 'module', dependencies: { mid: '^1.0.0' } }),
			),
			writeFile(join(outerStore, 'index.js'), 'export const outer = 1\n'),
			writeFile(
				join(midStore, 'package.json'),
				JSON.stringify({ name: 'mid', type: 'module', dependencies: { leaf: '^1.0.0' } }),
			),
			writeFile(join(midStore, 'index.js'), 'export const mid = 1\n'),
			writeFile(
				join(leafStore, 'package.json'),
				JSON.stringify({ name: 'leaf', type: 'module', pluxel: {} }),
			),
			writeFile(join(leafStore, 'index.js'), 'export const leaf = 1\n'),
			writeFile(
				join(workspacePeer, 'package.json'),
				JSON.stringify({ name: 'workspace-peer', type: 'module', main: './index.js' }),
			),
			writeFile(join(workspacePeer, 'index.js'), 'export const peer = 1\n'),
			writeFile(
				join(peerConsumer, 'package.json'),
				JSON.stringify({
					name: 'peer-consumer',
					type: 'module',
					peerDependencies: { 'workspace-peer': '^1.0.0' },
				}),
			),
			writeFile(join(peerConsumer, 'index.js'), 'export const consumer = 1\n'),
			writeFile(join(manifestless, 'index.js'), 'export const bare = 1\n'),
		])
		await Promise.all([
			symlink(midStore, join(pnpmRoot, 'outer@1.0.0', 'node_modules', 'mid'), 'dir'),
			symlink(leafStore, join(pnpmRoot, 'mid@1.0.0', 'node_modules', 'leaf'), 'dir'),
			symlink(workspacePeer, join(root, 'node_modules', 'workspace-peer'), 'dir'),
		])

		const classifier = createHostModuleClassifier()
		// mid's leaf dependency lives only under mid@1.0.0/node_modules, not outer@1.0.0/node_modules.
		expect(await classifier.classifyFile(join(outerStore, 'index.js'))).toBeNull()
		// Transitive peer pointing at workspace source must stay in Vite.
		expect(await classifier.classifyFile(join(peerConsumer, 'index.js'))).toBeNull()
		// A manifestless package inside node_modules must never inherit the consumer's outer package.json.
		expect(await classifier.classifyFile(join(manifestless, 'index.js'))).toBeNull()
	})

	it('isolates Host source conditions from default SSR loading', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const entryPath = join(root, 'entry.ts')
		await writePackage(root, 'fixture-dual', {
			name: 'fixture-dual',
			type: 'module',
			exports: { module: './index.mjs', node: './index.cjs', default: './index.mjs' },
		})
		await Promise.all([
			writeFile(join(root, 'node_modules', 'fixture-dual', 'index.mjs'), 'export default 42\n'),
			writeFile(join(root, 'node_modules', 'fixture-dual', 'index.cjs'), 'module.exports = 21\n'),
			writeFile(entryPath, "import answer from 'fixture-dual'\nexport { answer }\n"),
		])

		await withTestViteServer(
			{
				root,
				plugins: hostSourcePlugins(),
			},
			async (server) => {
				const mod = await importHostModule<{ answer: number }>(server, entryPath)
				expect(mod.answer).toBe(42)
				const compat = await server.ssrLoadModule(entryPath)
				expect(compat.answer).toBe(21)
				expect(server.environments.client.config.resolve.conditions).toContain('@pluxel/source')
				expect(server.environments.ssr.config.resolve.conditions).not.toContain('@pluxel/source')
			},
		)
	})

	it('keeps the Host environment separate from custom SSR environments', async () => {
		await using fixture = await createDiskFixture()
		let customSsrCreated = false
		await withTestViteServer(
			{
				root: fixture.path,
				environments: {
					ssr: {
						dev: {
							createEnvironment(name, config) {
								customSsrCreated = true
								return createRunnableDevEnvironment(name, config)
							},
						},
					},
				},
			},
			async (server) => {
				expect(customSsrCreated).toBe(true)
				expect(server.environments.client.config.consumer).toBe('client')
				expect(getHostModuleRunner(server)).toBe(
					(server.environments[HOST_VITE_ENVIRONMENT] as RunnableDevEnvironment).runner,
				)
				expect(server.environments.ssr).not.toBe(server.environments[HOST_VITE_ENVIRONMENT])
			},
		)
		await expect(
			createTestViteServer({
				root: fixture.path,
				environments: {
					[HOST_VITE_ENVIRONMENT]: {
						dev: {
							createEnvironment: () => {
								throw new Error('must not run')
							},
						},
					},
				},
			}),
		).rejects.toThrow(/owned by host/)
	})

	it('resolves source aliases and CommonJS through Vite while keeping Node imports out of browsers', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const entryPath = join(root, 'entry.ts')
		await mkdir(join(root, 'commonjs'))
		await writeFile(
			join(root, 'commonjs/index.cjs'),
			"const { basename } = require('node:path'); module.exports = { answer: 42, name: basename('/fixture/value') }\n",
		)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				include: ['**/*'],
				compilerOptions: {
					baseUrl: '.',
					paths: {
						'local-value': ['./value.ts'],
						'local-commonjs': ['./commonjs/index.cjs'],
					},
				},
			}),
		)
		await writeFile(join(root, 'value.ts'), 'export const increment: number = 1\n')
		await writeFile(
			join(root, 'browser-path.ts'),
			'export const basename = (value: string) => value\n',
		)
		await writeFile(
			join(root, 'browser.ts'),
			"import { basename } from 'node:path'; export const name = basename('/value')\n",
		)
		await writeFile(
			entryPath,
			"import value from 'local-commonjs'\nimport { increment } from 'local-value'\nimport { basename } from 'node:path'\nexport const answer: number = value.answer + increment\nexport const name = basename('/fixture/' + value.name)\n",
		)

		for (const packageMode of ['development', 'distribution'] as const) {
			await withTestViteServer(
				{
					root,
					plugins: [
						{
							name: 'test:early-host-consumer',
							enforce: 'pre',
							async configureServer(server) {
								const mod = await getHostModuleRunner(server).import<{
									answer: number
									name: string
								}>(entryPath)
								expect(mod.answer).toBe(43)
								expect(mod.name).toBe('value')
							},
						},
						...hostSourcePlugins(packageMode),
					],
				},
				async (server) => {
					const mod = await importHostModule<{ answer: number; name: string }>(server, entryPath)
					expect(mod.answer).toBe(43)
					expect(mod.name).toBe('value')
					await expect(server.environments.client.transformRequest('/browser.ts')).rejects.toThrow(
						/Node-only import.*node:path.*browser.ts/,
					)
				},
			)
		}
		await withTestViteServer(
			{
				root,
				resolve: { tsconfigPaths: false, alias: { 'node:path': join(root, 'browser-path.ts') } },
				plugins: hostSourcePlugins(),
			},
			async (server) => {
				await expect(importHostModule(server, entryPath)).rejects.toThrow(/local-commonjs/)
				const browser = await server.environments.client.transformRequest('/browser.ts')
				expect(browser?.code).toContain('/browser-path.ts')
			},
		)
	})

	it('loads SSR modules through the source-map aware Vite module runner', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const modulePath = join(root, 'probe.ts')
		await writeFile(
			modulePath,
			['export function captureStack() {', "  return new Error('probe').stack", '}', ''].join('\n'),
		)

		await withTestViteServer({ root }, async (server) => {
			const mod = await importHostModule<{ captureStack(): string }>(server, modulePath)

			expect(mod.captureStack()).toMatch(/probe\.ts:2:\d+/)
			await writeFile(modulePath, "export function captureStack() { return 'updated' }\n")
			invalidateHostModuleGraphFiles(server, [modulePath])
			invalidateHostModule(server, modulePath)
			const updated = await importHostModule<{ captureStack(): string }>(server, modulePath)
			expect(updated.captureStack()).toBe('updated')
		})
	})

	it('owns one SSR runner per Vite server and closes it with the server', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		let runner: ReturnType<typeof getHostModuleRunner> | undefined
		let runnerOpenDuringCloseBundle = false
		const server = await createTestViteServer({
			root,
			plugins: [
				{
					name: 'test:runner-close-order',
					closeBundle() {
						runnerOpenDuringCloseBundle = Boolean(runner && !runner.isClosed())
					},
				},
			],
		})
		const first = getHostModuleRunner(server)
		runner = first
		const second = getHostModuleRunner(server)
		expect(second).toBe(first)
		await server.close()
		expect(runnerOpenDuringCloseBundle).toBe(true)
		expect(first.isClosed()).toBe(true)
		await server.close()
	})

	it('loads real constructor and Part dependency facts through the Vite Module Runner', async () => {
		await using fixture = await createDiskFixture({
			'package.json': '{ "type": "module" }',
			'optional.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class Audit extends BasePlugin {}
`,
			'plugin.ts': `
import { BasePlugin, definePluginRef, Plugin, PluginPart, type PluginInit } from '@pluxel/core'
import { consumePluginDefinitionCandidate } from '@pluxel/core/internal'
import type { Audit } from './optional'
const AuditRef = definePluginRef<Audit>()
@Plugin() export class Provider extends BasePlugin {}
class Leaf extends PluginPart<Branch> {
	constructor(readonly provider: Provider) { super() }
	protected override init(init: PluginInit) { init.optional(AuditRef) }
}
class Branch extends PluginPart<Consumer> { readonly leaf = this.$use.part(Leaf) }
@Plugin() export class Consumer extends BasePlugin {
	constructor(readonly provider: Provider) { super() }
	readonly first = this.$use.part(Branch)
	readonly second = this.$use.part(Branch)
}
export function readDeclaration() { return consumePluginDefinitionCandidate(Consumer).declaration }
`,
		})
		const scope = fixture.getPath('node_modules/@pluxel')
		await mkdir(scope, { recursive: true })
		await symlink(fileURLToPath(new URL('../../core', import.meta.url)), join(scope, 'core'), 'dir')

		await withTestViteServer(
			{
				root: fixture.path,
				plugins: [hostViteSingletons(), ...hostSourcePlugins()],
			},
			async (server) => {
				const { readDeclaration } = await importHostModule<{
					readDeclaration(): ConcretePluginDefinitionDeclaration
				}>(server, fixture.getPath('plugin.ts'))
				const declaration = readDeclaration()
				const provider = {
					entry: { kind: 'source-entry', sourceSpace: 'app', path: 'plugin.ts' },
					exportName: 'Provider',
				}
				const audit = {
					entry: { kind: 'source-entry', sourceSpace: 'app', path: 'optional.ts' },
					exportName: 'Audit',
				}
				expect(declaration).toMatchObject({
					constructorRequires: [provider],
					requires: [provider],
					optional: [audit],
				})
				expect(declaration.dependencyRequests).toEqual([
					{ definition: provider, mode: 'required', partPath: [] },
					{ definition: provider, mode: 'required', partPath: ['first', 'leaf'] },
					{ definition: audit, mode: 'optional', partPath: ['first', 'leaf'] },
					{ definition: provider, mode: 'required', partPath: ['second', 'leaf'] },
					{ definition: audit, mode: 'optional', partPath: ['second', 'leaf'] },
				])
			},
		)
	})

	it('externalizes pure third-party node_modules ESM graphs to Node while keeping query imports in Vite', async () => {
		await using fixture = await createDiskFixture()
		const root = fixture.path
		const pkgRoot = join(root, 'node_modules', 'fixture-third-party-graph')
		await writePackage(
			root,
			'fixture-third-party-graph',
			{
				name: 'fixture-third-party-graph',
				type: 'module',
				exports: { '.': './index.js', './raw-target.js': './raw-target.js' },
			},
			"export { inner } from './internal.js'\n",
		)
		await Promise.all([
			writeFile(join(pkgRoot, 'internal.js'), "export const inner = { origin: 'node' }\n"),
			writeFile(join(pkgRoot, 'raw-target.js'), "export const rawTarget = 'vite-raw'\n"),
		])
		const entryPath = join(root, 'entry.ts')
		await writeFile(
			entryPath,
			[
				"import { inner } from 'fixture-third-party-graph'",
				"import raw from 'fixture-third-party-graph/raw-target.js?raw'",
				'export { inner, raw }',
			].join('\n'),
		)
		const nativeMod = await import(/* @vite-ignore */ pathToFileURL(join(pkgRoot, 'index.js')).href)

		await withTestViteServer(
			{
				root,
				plugins: [...hostSourcePlugins()],
			},
			async (server) => {
				const loaded = await importHostModule<{ inner: object; raw: string }>(server, entryPath)
				expect(loaded.inner).toBe(nativeMod.inner)
				expect(loaded.raw).toContain("rawTarget = 'vite-raw'")
				expect(isHostNativeModule(server, join(pkgRoot, 'index.js'))).toBe(true)
				const graph = server.environments[HOST_VITE_ENVIRONMENT]!.moduleGraph
				// Entry is externalized before Vite transform; internal submodules never enter Vite's graph.
				expect(graph.getModuleById(join(pkgRoot, 'index.js'))?.transformResult).toBeNull()
				expect([...graph.idToModuleMap.keys()]).not.toContain(join(pkgRoot, 'internal.js'))
			},
		)
	})

	it('resolves PLUXEL_HOST_BIND and PLUXEL_HOST_PORT in hostVite config hook with safe defaults', () => {
		const [lifecycle] = hostVite({ entry: './src/app.ts' })
		const configHook = (lifecycle as { config?: (config: InlineConfig) => InlineConfig }).config!
		try {
			vi.stubEnv('PLUXEL_HOST_BIND', undefined)
			vi.stubEnv('HOST', undefined)
			vi.stubEnv('PLUXEL_HOST_PORT', undefined)
			vi.stubEnv('PORT', undefined)
			expect(configHook({})).toEqual({ server: { host: '127.0.0.1' } })
			expect(configHook({ server: { host: '0.0.0.0', port: 4310 } })).toEqual({
				server: { host: '0.0.0.0' },
			})

			vi.stubEnv('PLUXEL_HOST_BIND', '0.0.0.0')
			vi.stubEnv('PLUXEL_HOST_PORT', '4555')
			expect(configHook({ server: { host: '127.0.0.1', port: 4310 } })).toEqual({
				server: { host: '0.0.0.0', port: 4555, strictPort: true },
			})
		} finally {
			vi.unstubAllEnvs()
		}
	})
})

async function writePackage(
	root: string,
	name: string,
	manifest: Record<string, unknown>,
	source = 'export default true\n',
) {
	const packageRoot = join(root, 'node_modules', name)
	await mkdir(packageRoot, { recursive: true })
	await Promise.all([
		writeFile(join(packageRoot, 'package.json'), JSON.stringify(manifest)),
		writeFile(join(packageRoot, 'index.js'), source),
	])
}
