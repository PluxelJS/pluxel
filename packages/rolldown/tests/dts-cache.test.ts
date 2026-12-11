import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'
import { build } from 'vite-plus/pack'
import { definePluxelPluginPack, pluginPackage } from '../src/index'
import { runWithTsdown } from '../src/internal-cli'
import { PLUXEL_PARAGLIDE_SETTINGS } from '../src/i18n/compiler'
import { resolveBuildContext } from '../src/tsdown/config'
import { preparePluginDtsCache } from '../src/tsdown/dts-cache'
import { hasAuthorTypeExports } from '../src/tsdown/package'

function coreFixtureFiles(): Record<string, string> {
	return {
		'node_modules/@pluxel/core/package.json': JSON.stringify({
			name: '@pluxel/core',
			version: '1.1.0',
			type: 'module',
			types: './index.d.ts',
			exports: {
				'.': { types: './index.d.ts', default: './index.js' },
				'./package.json': './package.json',
			},
		}),
		'node_modules/@pluxel/core/index.js':
			'export class BasePlugin {}\nexport function Plugin() { return (target) => target }\n',
		'node_modules/@pluxel/core/index.d.ts':
			'export declare class BasePlugin {}\nexport declare function Plugin(options?: { displayName?: string }): ClassDecorator\n',
	}
}

async function runPluginBuild(projectRoot: string): Promise<void> {
	const previousCwd = process.cwd()
	process.chdir(projectRoot)
	try {
		const context = await resolveBuildContext({ watch: false, debug: false })
		await runWithTsdown({
			context,
			log: () => {},
			packagePlugin: pluginPackage({ root: context.projectRoot, log: () => {} }),
		})
	} finally {
		process.chdir(previousCwd)
	}
}

describe('pluxel plugin DTS content-addressed cache', () => {
	it('caches emitted declarations across clean builds, ignores excluded UI files, and invalidates on source or tsconfig changes', async () => {
		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'package.json': JSON.stringify(
				{
					name: 'pluxel-plugin-dts-cache-fixture',
					version: '1.0.0',
					type: 'module',
					types: './dist/index.d.mts',
					exports: {
						'.': {
							'@pluxel/hmr': './src/index.ts',
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
					},
					peerDependencies: {
						'@pluxel/core': '^1.1.0',
					},
					pluxel: {
						artifactRoot: 'dist',
						nodeArtifacts: true,
						workbenchArtifacts: false,
					},
				},
				null,
				2,
			),
			'tsconfig.json': JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2023',
						module: 'ESNext',
						moduleResolution: 'bundler',
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						experimentalDecorators: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'tsconfig.build.json': JSON.stringify(
				{
					extends: './tsconfig.json',
					include: ['src'],
					exclude: ['src/ui'],
				},
				null,
				2,
			),
			'tsdown.config.ts': `export default {
	tsconfig: './tsconfig.build.json',
	entry: { index: 'src/index.ts' },
	dts: true,
	format: ['esm'],
	clean: true,
}\n`,
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'

export function greet(name: string) {
	return { greeting: 'hello ' + name }
}

@Plugin({ displayName: 'Cache Fixture' })
export class CacheFixturePlugin extends BasePlugin {
	readonly version = 1
}
`,
			'src/ui/panel.tsx': `export function Panel() { return null }\n`,
		})

		const dtsCacheDir = resolve(fixture.path, '.pluxel/plugin-artifacts/dts')
		const dtsOutputPath = resolve(fixture.path, 'dist/index.d.mts')

		// 1. Cold build: runs tsgo and populates .pluxel/plugin-artifacts/dts/
		await runPluginBuild(fixture.path)
		const firstDts = await readFile(dtsOutputPath, 'utf8')
		expect(firstDts).toContain('CacheFixturePlugin')
		expect(firstDts).toContain('greet')

		const rawCacheEntries = await readdir(dtsCacheDir)
		const cacheEntries = rawCacheEntries.filter((name) => name.endsWith('.json'))
		expect(cacheEntries).toHaveLength(1)
		const firstCacheFile = resolve(dtsCacheDir, cacheEntries[0]!)
		const firstCachePayload = JSON.parse(await readFile(firstCacheFile, 'utf8')) as {
			version: number
			key: string
			payload: { extraInputs: Record<string, string>; files: Record<string, string> }
		}
		expect(Object.keys(firstCachePayload.payload.files)).toEqual(['index.d.mts'])

		// 2. Warm rebuild after editing excluded src/ui/panel.tsx: must HIT cache and preserve exact output.
		// Verify cache hit by injecting a recognizable comment into the cached file (proving tsgo was skipped).
		const sentinel = '/* cached-dts-sentinel */\n'
		await writeFile(
			firstCacheFile,
			JSON.stringify({
				...firstCachePayload,
				payload: {
					...firstCachePayload.payload,
					files: { 'index.d.mts': sentinel + firstCachePayload.payload.files['index.d.mts'] },
				},
			}),
			'utf8',
		)
		await writeFile(
			resolve(fixture.path, 'src/ui/panel.tsx'),
			'export function Panel() { return "updated-ui" }\n',
			'utf8',
		)
		await runPluginBuild(fixture.path)
		const cachedDts = await readFile(dtsOutputPath, 'utf8')
		expect(cachedDts.startsWith(sentinel)).toBe(true)

		// 3. Corrupt cache file: must recover cleanly via fresh tsgo build.
		await writeFile(firstCacheFile, '{not valid json', 'utf8')
		await runPluginBuild(fixture.path)
		const recoveredDts = await readFile(dtsOutputPath, 'utf8')
		expect(recoveredDts).toBe(firstDts)

		// 4. Edit tracked src/index.ts: must invalidate cache and emit updated types.
		await writeFile(
			resolve(fixture.path, 'src/index.ts'),
			`import { BasePlugin, Plugin } from '@pluxel/core'

export function farewell(name: string) {
	return { message: 'bye ' + name }
}

@Plugin({ displayName: 'Cache Fixture' })
export class CacheFixturePlugin extends BasePlugin {
	readonly version = 2
}
`,
			'utf8',
		)
		await runPluginBuild(fixture.path)
		const updatedDts = await readFile(dtsOutputPath, 'utf8')
		expect(updatedDts).toContain('farewell')
		expect(updatedDts).not.toContain('greet')
		const rawUpdatedEntries = await readdir(dtsCacheDir)
		const updatedCacheEntries = rawUpdatedEntries.filter((name) => name.endsWith('.json'))
		expect(updatedCacheEntries).toHaveLength(2)

		// 5. Edit tsconfig.build.json: must change cache key and invalidate.
		await writeFile(
			resolve(fixture.path, 'tsconfig.build.json'),
			JSON.stringify(
				{
					extends: './tsconfig.json',
					compilerOptions: { stripInternal: true },
					include: ['src'],
					exclude: ['src/ui'],
				},
				null,
				2,
			),
			'utf8',
		)
		await runPluginBuild(fixture.path)
		const rawTsconfigEntries = await readdir(dtsCacheDir)
		const tsconfigInvalidatedEntries = rawTsconfigEntries.filter((name) => name.endsWith('.json'))
		expect(tsconfigInvalidatedEntries).toHaveLength(3)
	}, 60_000)

	it('bypasses the cache when tsconfig enables isolatedDeclarations (Oxc fast path)', async () => {
		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'package.json': JSON.stringify(
				{
					name: 'pluxel-plugin-oxc-dts-fixture',
					version: '1.0.0',
					type: 'module',
					peerDependencies: { '@pluxel/core': '^1.1.0' },
				},
				null,
				2,
			),
			'tsconfig.build.json': JSON.stringify(
				{
					compilerOptions: {
						declaration: true,
						isolatedDeclarations: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'src/index.ts': 'export const value: number = 42\n',
		})
		await mkdir(resolve(fixture.path, 'dist'), { recursive: true })
		const controller = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: {
				watch: false,
				dts: {},
				tsconfig: './tsconfig.build.json',
				outDir: resolve(fixture.path, 'dist'),
				format: 'es',
				entry: { index: resolve(fixture.path, 'src/index.ts') },
			} as never,
		})
		expect(controller).toBeUndefined()
	})

	it('invalidates the cache when a linked workspace dependency updates its declarations', async () => {
		await using fixture = await createDiskFixture({
			'workspace-dep/package.json': JSON.stringify({
				name: '@acme/shared-types',
				version: '1.0.0',
				type: 'module',
				types: './dist/index.d.mts',
				exports: {
					'.': { types: './dist/index.d.mts', default: './dist/index.mjs' },
					'./package.json': './package.json',
				},
			}),
			'workspace-dep/dist/index.mjs': 'export const shared = 1\n',
			'workspace-dep/dist/index.d.mts': 'export interface SharedPayload { readonly v: 1 }\n',
			'plugin/node_modules/@pluxel/core/package.json': JSON.stringify({
				name: '@pluxel/core',
				version: '1.1.0',
				type: 'module',
				types: './index.d.ts',
				exports: {
					'.': { types: './index.d.ts', default: './index.js' },
					'./package.json': './package.json',
				},
			}),
			'plugin/node_modules/@pluxel/core/index.js':
				'export class BasePlugin {}\nexport function Plugin() { return (target) => target }\n',
			'plugin/node_modules/@pluxel/core/index.d.ts':
				'export declare class BasePlugin {}\nexport declare function Plugin(options?: { displayName?: string }): ClassDecorator\n',
			'plugin/package.json': JSON.stringify({
				name: 'pluxel-plugin-ws-dep-fixture',
				version: '1.0.0',
				type: 'module',
				dependencies: { '@acme/shared-types': 'workspace:*' },
				peerDependencies: { '@pluxel/core': '^1.1.0' },
			}),
			'plugin/tsconfig.build.json': JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					noEmit: true,
					skipLibCheck: true,
				},
				include: ['src'],
			}),
			'plugin/src/index.ts': `import type { SharedPayload } from '@acme/shared-types'
export function make(): SharedPayload { return { v: 1 } }
`,
		})

		const pluginRoot = resolve(fixture.path, 'plugin')
		const depScopeDir = resolve(pluginRoot, 'node_modules/@acme')
		await mkdir(depScopeDir, { recursive: true })
		await symlink(resolve(fixture.path, 'workspace-dep'), resolve(depScopeDir, 'shared-types'))

		const resolvedStub = {
			watch: false,
			dts: {},
			tsconfig: './tsconfig.build.json',
			outDir: resolve(pluginRoot, 'dist'),
			format: 'es',
			entry: { index: resolve(pluginRoot, 'src/index.ts') },
		} as never

		const before = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: resolvedStub,
		})
		expect(before).toBeDefined()

		await writeFile(
			resolve(fixture.path, 'workspace-dep/dist/index.d.mts'),
			'export interface SharedPayload { readonly v: 2; readonly extra: string }\n',
			'utf8',
		)
		const after = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: resolvedStub,
		})
		expect(after).toBeDefined()
		expect(after!.key).not.toBe(before!.key)
	})

	it('skips CJS/isolatedDeclarations overrides and handles diamond extends, ${configDir}, excluded imports, and transitive workspace types', async () => {
		await using fixture = await createDiskFixture({
			'leaf-dep/package.json': JSON.stringify({
				name: '@acme/leaf-types',
				version: '1.0.0',
				type: 'module',
				types: './types/api.d.ts',
				exports: {
					'.': { types: './types/api.d.ts', default: './lib/index.js' },
					'./package.json': './package.json',
				},
			}),
			'leaf-dep/types/api.d.ts': 'export interface LeafShape { readonly id: string }\n',
			'mid-dep/package.json': JSON.stringify({
				name: '@acme/mid-types',
				version: '1.0.0',
				type: 'module',
				dependencies: { '@acme/leaf-types': 'workspace:*' },
				exports: {
					'.': { types: './dist/index.d.mts', default: './dist/index.mjs' },
					'./package.json': './package.json',
				},
			}),
			'mid-dep/dist/index.d.mts': 'export type { LeafShape } from "@acme/leaf-types"\n',
			'tsconfig.root.json': JSON.stringify({
				compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'bundler' },
				include: ['${configDir}/src'],
				exclude: ['${configDir}/src/ui'],
			}),
			'tsconfig.a.json': JSON.stringify({ extends: './tsconfig.root.json' }),
			'tsconfig.b.json': JSON.stringify({ extends: './tsconfig.root.json' }),
			'plugin/package.json': JSON.stringify({
				name: 'pluxel-plugin-diamond-fixture',
				version: '1.0.0',
				type: 'module',
				dependencies: { '@acme/mid-types': 'workspace:*' },
			}),
			'plugin/tsconfig.build.json': JSON.stringify({
				extends: ['../tsconfig.a.json', '../tsconfig.b.json'],
			}),
			'plugin/src/index.ts': `import type { PanelProps } from './ui/props'
export type Props = PanelProps
`,
			'plugin/src/ui/props.ts': 'export interface PanelProps { readonly open: boolean }\n',
		})

		const pluginRoot = resolve(fixture.path, 'plugin')
		await mkdir(resolve(fixture.path, 'mid-dep/node_modules/@acme'), { recursive: true })
		await symlink(
			resolve(fixture.path, 'leaf-dep'),
			resolve(fixture.path, 'mid-dep/node_modules/@acme/leaf-types'),
		)
		await mkdir(resolve(pluginRoot, 'node_modules/@acme'), { recursive: true })
		await symlink(
			resolve(fixture.path, 'mid-dep'),
			resolve(pluginRoot, 'node_modules/@acme/mid-types'),
		)

		const baseResolved = {
			watch: false,
			dts: {},
			tsconfig: './tsconfig.build.json',
			outDir: resolve(pluginRoot, 'dist'),
			format: 'es' as const,
			entry: { index: resolve(pluginRoot, 'src/index.ts') },
		}

		// CJS format and dts.compilerOptions.isolatedDeclarations both bypass the cache.
		expect(
			await preparePluginDtsCache({
				root: pluginRoot,
				packageJsonPath: resolve(pluginRoot, 'package.json'),
				resolved: { ...baseResolved, format: 'cjs' } as never,
			}),
		).toBeUndefined()
		expect(
			await preparePluginDtsCache({
				root: pluginRoot,
				packageJsonPath: resolve(pluginRoot, 'package.json'),
				resolved: {
					...baseResolved,
					dts: { compilerOptions: { isolatedDeclarations: true } },
				} as never,
			}),
		).toBeUndefined()

		// Diamond extends + ${configDir} succeeds and tracks imported excluded files + transitive workspace types.
		const initial = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: baseResolved as never,
		})
		expect(initial).toBeDefined()

		await writeFile(
			resolve(pluginRoot, 'src/ui/props.ts'),
			'export interface PanelProps { readonly open: boolean; readonly title: string }\n',
			'utf8',
		)
		const afterExcludedImportEdit = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: baseResolved as never,
		})
		expect(afterExcludedImportEdit?.key).not.toBe(initial!.key)

		await writeFile(
			resolve(fixture.path, 'leaf-dep/types/api.d.ts'),
			'export interface LeafShape { readonly id: number }\n',
			'utf8',
		)
		const afterTransitiveDepEdit = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: baseResolved as never,
		})
		expect(afterTransitiveDepEdit?.key).not.toBe(afterExcludedImportEdit!.key)
	})

	it('disables implicit DTS when package.json only declares ./control types', async () => {
		expect(
			hasAuthorTypeExports({
				exports: {
					'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
					'./control': { types: './dist/control/index.d.mts', default: './dist/control/index.mjs' },
				},
			}),
		).toBe(false)
		expect(
			hasAuthorTypeExports({
				exports: {
					'.': { types: './dist/index.d.mts', default: './dist/index.mjs' },
				},
			}),
		).toBe(true)

		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'package.json': JSON.stringify(
				{
					name: 'pluxel-private-control-only-fixture',
					version: '1.0.0',
					private: true,
					type: 'module',
					exports: {
						'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
						'./control': {
							types: './dist/control/index.d.mts',
							import: './dist/control/index.mjs',
							default: './dist/control/index.mjs',
						},
					},
					peerDependencies: { '@pluxel/core': '^1.1.0' },
					pluxel: {
						control: './dist/control/manifest.json',
						artifactRoot: 'dist',
						nodeArtifacts: true,
						workbenchArtifacts: false,
					},
				},
				null,
				2,
			),
			'tsconfig.json': JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2023',
						module: 'ESNext',
						moduleResolution: 'bundler',
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						experimentalDecorators: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'tsdown.config.ts': `export default {
	tsconfig: './tsconfig.json',
	entry: { index: 'src/index.ts' },
	format: ['esm'],
	clean: true,
}\n`,
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin({ displayName: 'Private Fixture' })
export class PrivateFixturePlugin extends BasePlugin {}
`,
		})

		await runPluginBuild(fixture.path)
		expect(existsSync(resolve(fixture.path, 'dist/index.mjs'))).toBe(true)
		expect(existsSync(resolve(fixture.path, 'dist/index.d.mts'))).toBe(false)
		expect(existsSync(resolve(fixture.path, 'dist/control/index.d.mts'))).toBe(true)
	}, 60_000)

	it('prepares Paraglide i18n before DTS cache fingerprinting so clean rebuilds hit and message edits invalidate', async () => {
		const messageFormat = fileURLToPath(import.meta.resolve('@inlang/plugin-message-format'))
		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'package.json': JSON.stringify(
				{
					name: 'pluxel-plugin-i18n-dts-cache-fixture',
					version: '1.0.0',
					type: 'module',
					types: './dist/index.d.mts',
					imports: {
						'#i18n': './.pluxel/i18n/index.js',
						'#i18n/messages': './.pluxel/i18n/messages.js',
					},
					exports: {
						'.': {
							'@pluxel/hmr': './src/index.ts',
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
					},
					peerDependencies: { '@pluxel/core': '^1.1.0' },
					pluxel: {
						artifactRoot: 'dist',
						nodeArtifacts: true,
						workbenchArtifacts: false,
					},
				},
				null,
				2,
			),
			[PLUXEL_PARAGLIDE_SETTINGS]: JSON.stringify({
				baseLocale: 'en',
				locales: ['en'],
				modules: [messageFormat],
				'plugin.inlang.messageFormat': { pathPattern: './messages/{locale}.json' },
			}),
			'messages/en.json': JSON.stringify({ hello: 'Hello {name}' }),
			'tsconfig.json': JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2023',
						module: 'ESNext',
						moduleResolution: 'bundler',
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						experimentalDecorators: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'tsdown.config.ts': `export default {
	tsconfig: './tsconfig.json',
	entry: { index: 'src/index.ts' },
	dts: true,
	format: ['esm'],
	clean: true,
}\n`,
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
import { m } from '#i18n/messages'

export const formatGreeting = m.hello

@Plugin({ displayName: 'I18n DTS Fixture' })
export class I18nDtsFixturePlugin extends BasePlugin {}
`,
		})

		const dtsCacheDir = resolve(fixture.path, '.pluxel/plugin-artifacts/dts')
		const dtsOutputPath = resolve(fixture.path, 'dist/index.d.mts')

		// Build 1 on clean tree (no pre-existing .pluxel/i18n/) populates both i18n and DTS cache.
		await runPluginBuild(fixture.path)
		expect(await readFile(dtsOutputPath, 'utf8')).toContain('name:')
		const rawFirstEntries = await readdir(dtsCacheDir)
		const entriesAfterFirst = rawFirstEntries.filter((name) => name.endsWith('.json'))
		expect(entriesAfterFirst).toHaveLength(1)

		// Build 2 with unchanged messages must HIT the same DTS cache entry (no second entry created).
		await runPluginBuild(fixture.path)
		const rawSecondEntries = await readdir(dtsCacheDir)
		const entriesAfterSecond = rawSecondEntries.filter((name) => name.endsWith('.json'))
		expect(entriesAfterSecond).toEqual(entriesAfterFirst)

		// Build 3 after editing messages/en.json must invalidate DTS cache and emit updated param type.
		await writeFile(
			resolve(fixture.path, 'messages/en.json'),
			JSON.stringify({ hello: 'Hello {count}' }),
			'utf8',
		)
		await runPluginBuild(fixture.path)
		const updatedDts = await readFile(dtsOutputPath, 'utf8')
		expect(updatedDts).toContain('count:')
		expect(updatedDts).not.toContain('name:')
	}, 60_000)

	it('bypasses DTS cache for custom user plugins and invalidates on paths aliases and hoisted @types', async () => {
		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'node_modules/@types/demo-ambient/package.json': JSON.stringify({
				name: '@types/demo-ambient',
				version: '1.0.0',
			}),
			'node_modules/@types/demo-ambient/index.d.ts': 'declare global { type DemoAmbient = 1 }\n',
			'package.json': JSON.stringify({
				name: 'pluxel-plugin-custom-dts-fixture',
				version: '1.0.0',
				type: 'module',
				types: './dist/index.d.mts',
				peerDependencies: { '@pluxel/core': '^1.1.0' },
			}),
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					paths: {
						'@extra/*': ['./extra/*'],
					},
				},
				include: ['src'],
			}),
			'extra/types.ts': 'export interface ExtraShape { version: 1 }\n',
			'src/index.ts': "export type { ExtraShape } from '@extra/types'\n",
		})

		const ownedPlugin = { name: 'pluxel:plugin-package' }
		const baseResolved = {
			watch: false,
			format: 'es',
			dts: true,
			tsconfig: './tsconfig.json',
			outDir: resolve(fixture.path, 'dist'),
			entry: { index: 'src/index.ts' },
			plugins: [ownedPlugin],
		} as unknown as Parameters<typeof preparePluginDtsCache>[0]['resolved']

		// Custom user plugin or fromVite must bypass the DTS cache.
		expect(
			await preparePluginDtsCache({
				root: fixture.path,
				packageJsonPath: resolve(fixture.path, 'package.json'),
				resolved: {
					...baseResolved,
					plugins: [ownedPlugin, { name: 'user:custom-codegen' }],
				} as typeof baseResolved,
				ownedPlugins: new Set([ownedPlugin]),
			}),
		).toBeUndefined()
		expect(
			await preparePluginDtsCache({
				root: fixture.path,
				packageJsonPath: resolve(fixture.path, 'package.json'),
				resolved: { ...baseResolved, fromVite: true } as typeof baseResolved,
				ownedPlugins: new Set([ownedPlugin]),
			}),
		).toBeUndefined()

		const initial = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		expect(initial).toBeDefined()

		// Updating a tsconfig paths alias target outside `include` must invalidate the key.
		await writeFile(
			resolve(fixture.path, 'extra/types.ts'),
			'export interface ExtraShape { version: 2 }\n',
			'utf8',
		)
		const afterPathAliasEdit = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		expect(afterPathAliasEdit?.key).not.toBe(initial?.key)

		// Updating a hoisted @types package (not declared in package.json) must invalidate the key.
		await writeFile(
			resolve(fixture.path, 'node_modules/@types/demo-ambient/package.json'),
			JSON.stringify({ name: '@types/demo-ambient', version: '2.0.0' }),
			'utf8',
		)
		const afterAmbientTypesEdit = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		expect(afterAmbientTypesEdit?.key).not.toBe(afterPathAliasEdit?.key)

		// Framework workspace deps exposing `@pluxel/source` must NOT invalidate plugin DTS cache on src-only edits
		// when the plugin's tsconfig uses `customConditions: ['@pluxel/hmr']`.
		await mkdir(resolve(fixture.path, 'framework-dep/src'), { recursive: true })
		await mkdir(resolve(fixture.path, 'framework-dep/dist'), { recursive: true })
		await writeFile(
			resolve(fixture.path, 'framework-dep/package.json'),
			JSON.stringify({
				name: '@acme/framework-dep',
				version: '1.0.0',
				exports: {
					'.': {
						'@pluxel/source': './src/index.ts',
						types: './dist/index.d.mts',
						default: './dist/index.mjs',
					},
				},
			}),
			'utf8',
		)
		await writeFile(
			resolve(fixture.path, 'framework-dep/src/index.ts'),
			'export const impl = 1\n',
			'utf8',
		)
		await writeFile(
			resolve(fixture.path, 'framework-dep/dist/index.d.mts'),
			'export declare const impl: number\n',
			'utf8',
		)
		await mkdir(resolve(fixture.path, 'node_modules/@acme'), { recursive: true })
		await symlink(
			resolve(fixture.path, 'framework-dep'),
			resolve(fixture.path, 'node_modules/@acme/framework-dep'),
			'junction',
		)
		await writeFile(
			resolve(fixture.path, 'package.json'),
			JSON.stringify({
				name: 'pluxel-plugin-custom-dts-fixture',
				version: '1.0.0',
				type: 'module',
				types: './dist/index.d.mts',
				peerDependencies: { '@pluxel/core': '^1.1.0', '@acme/framework-dep': '^1.0.0' },
			}),
			'utf8',
		)
		await writeFile(
			resolve(fixture.path, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					customConditions: ['@pluxel/hmr'],
					paths: { '@extra/*': ['./extra/*'] },
				},
				include: ['src'],
			}),
			'utf8',
		)
		const beforeFrameworkSrcEdit = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		await writeFile(
			resolve(fixture.path, 'framework-dep/src/index.ts'),
			'export const impl = 2\n',
			'utf8',
		)
		const afterFrameworkSrcEdit = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		expect(afterFrameworkSrcEdit?.key).toBe(beforeFrameworkSrcEdit?.key)

		await writeFile(
			resolve(fixture.path, 'framework-dep/dist/index.d.mts'),
			'export declare const impl: string\n',
			'utf8',
		)
		const afterFrameworkDtsEdit = await preparePluginDtsCache({
			root: fixture.path,
			packageJsonPath: resolve(fixture.path, 'package.json'),
			resolved: baseResolved,
			ownedPlugins: new Set([ownedPlugin]),
		})
		expect(afterFrameworkDtsEdit?.key).not.toBe(beforeFrameworkSrcEdit?.key)
	})

	it('honors tsconfig emitDecoratorMetadata and explicit transform overrides in direct definePluxelPluginPack builds', async () => {
		await using fixture = await createDiskFixture({
			...coreFixtureFiles(),
			'package.json': JSON.stringify(
				{
					name: 'pluxel-plugin-decorator-metadata-fixture',
					version: '1.0.0',
					type: 'module',
					exports: {
						'.': {
							'@pluxel/hmr': './src/index.ts',
							default: './dist/index.mjs',
						},
					},
					peerDependencies: { '@pluxel/core': '^1.1.0' },
					pluxel: {
						artifactRoot: 'dist',
						nodeArtifacts: true,
						workbenchArtifacts: false,
					},
				},
				null,
				2,
			),
			'tsconfig.json': JSON.stringify(
				{
					compilerOptions: {
						target: 'ES2023',
						module: 'ESNext',
						moduleResolution: 'bundler',
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						experimentalDecorators: true,
						emitDecoratorMetadata: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'

function Mark(): ClassDecorator {
	return () => {}
}

class Token {}

@Mark()
export class DecoratedHelper {
	constructor(public token: Token) {}
}

@Plugin({ displayName: 'Decorator Metadata Fixture' })
export class DecoratorMetadataPlugin extends BasePlugin {}
`,
		})

		// Direct tsdown build via definePluxelPluginPack (without pluxel CLI wrapper) runs pluginPackage()
		// and inherits emitDecoratorMetadata: true from tsconfig.json without redundant conflict warnings.
		const inheritedConflicts: string[] = []
		await build({
			config: false,
			cwd: fixture.path,
			...definePluxelPluginPack({
				entry: { index: 'src/index.ts' },
				dts: false,
				minify: false,
				inputOptions: {
					onLog(level, log, defaultHandler) {
						if (log.code === 'CONFIGURATION_FIELD_CONFLICT') {
							inheritedConflicts.push(log.message)
						}
						defaultHandler(level, log)
					},
				},
				pluxel: { root: fixture.path, log: () => {}, workbench: false },
			}),
		})
		const inheritedJs = await readFile(resolve(fixture.path, 'dist/index.mjs'), 'utf8')
		expect(inheritedJs).toContain('design:paramtypes')
		expect(inheritedJs).toContain('__setPluginDefinition')
		expect(inheritedConflicts).toEqual([])

		// Explicit inputOptions.transform.decorator.emitDecoratorMetadata: false overrides tsconfig.json
		// and preserves the real conflict warning for emitDecoratorMetadata while still suppressing experimentalDecorators.
		const overrideConflicts: string[] = []
		await build({
			config: false,
			cwd: fixture.path,
			...definePluxelPluginPack({
				entry: { index: 'src/index.ts' },
				dts: false,
				minify: false,
				inputOptions: {
					transform: {
						decorator: { emitDecoratorMetadata: false },
					},
					onLog(level, log, defaultHandler) {
						if (log.code === 'CONFIGURATION_FIELD_CONFLICT') {
							overrideConflicts.push(log.message)
						}
						defaultHandler(level, log)
					},
				},
				pluxel: { root: fixture.path, log: () => {}, workbench: false },
			}),
		})
		const overriddenJs = await readFile(resolve(fixture.path, 'dist/index.mjs'), 'utf8')
		expect(overriddenJs).not.toContain('design:paramtypes')
		expect(overriddenJs).toContain('__setPluginDefinition')
		expect(overrideConflicts).toHaveLength(1)
		expect(overrideConflicts[0]).toContain('compilerOptions.emitDecoratorMetadata')
	}, 60_000)
})
