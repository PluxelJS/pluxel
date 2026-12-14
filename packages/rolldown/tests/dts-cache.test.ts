import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'
import { build, type UserConfig } from 'vite-plus/pack'
import { pluginPackage } from '../src/index'
import { PLUXEL_PARAGLIDE_SETTINGS } from '../src/i18n/compiler'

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

async function runPluginPack(projectRoot: string, config: UserConfig): Promise<void> {
	const result = await build({
		config: false,
		report: false,
		logLevel: 'silent',
		cwd: projectRoot,
		...config,
		plugins: [
			...(Array.isArray(config.plugins) ? config.plugins : config.plugins ? [config.plugins] : []),
			pluginPackage({ root: projectRoot, log: () => {} }),
		],
	})
	await Promise.all(result.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
}

describe('pluxel plugin DTS content-addressed cache', () => {
	it('caches emitted declarations across clean builds, tolerates vite-plus:external-dts-type-only, ignores excluded UI files, and invalidates on source changes', async () => {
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
						types: [],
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
		// Simulate Vite+ `vp pack` injecting its built-in `vite-plus:external-dts-type-only` plugin.
		const packConfig: UserConfig = {
			tsconfig: './tsconfig.build.json',
			entry: { index: 'src/index.ts' },
			dts: true,
			plugins: [{ name: 'vite-plus:external-dts-type-only' }],
		}

		// 1. Cold build: runs tsgo and populates .pluxel/plugin-artifacts/dts/
		await runPluginPack(fixture.path, packConfig)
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
		await runPluginPack(fixture.path, packConfig)
		const cachedDts = await readFile(dtsOutputPath, 'utf8')
		expect(cachedDts.startsWith(sentinel)).toBe(true)

		// 3. Edit tracked src/index.ts: must invalidate cache and emit updated types.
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
		await runPluginPack(fixture.path, packConfig)
		const updatedDts = await readFile(dtsOutputPath, 'utf8')
		expect(updatedDts).toContain('farewell')
		expect(updatedDts).not.toContain('greet')
		const rawUpdatedEntries = await readdir(dtsCacheDir)
		const updatedCacheEntries = rawUpdatedEntries.filter((name) => name.endsWith('.json'))
		expect(updatedCacheEntries).toHaveLength(2)
	}, 60_000)

	it('defaults dts to false for control-only packages and requires explicit dts when author types are exported', async () => {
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
						types: [],
						experimentalDecorators: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin({ displayName: 'Private Fixture' })
export class PrivateFixturePlugin extends BasePlugin {}
`,
		})

		await runPluginPack(fixture.path, { entry: { index: 'src/index.ts' } })
		expect(existsSync(resolve(fixture.path, 'dist/index.mjs'))).toBe(true)
		expect(existsSync(resolve(fixture.path, 'dist/index.d.mts'))).toBe(false)
		expect(existsSync(resolve(fixture.path, 'dist/control/index.d.mts'))).toBe(true)

		// Declaring built types outside ./control without explicit pack.dts must fail fast.
		const pkgPath = resolve(fixture.path, 'package.json')
		const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
		pkg.exports['.'].types = './dist/index.d.mts'
		await writeFile(pkgPath, JSON.stringify(pkg, null, 2))
		await expect(runPluginPack(fixture.path, { entry: { index: 'src/index.ts' } })).rejects.toThrow(
			/declares built type exports outside \.\/control; set pack\.dts explicitly/,
		)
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
						types: [],
						experimentalDecorators: true,
					},
					include: ['src'],
				},
				null,
				2,
			),
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
import { m } from '#i18n/messages'

export const formatGreeting = m.hello

@Plugin({ displayName: 'I18n DTS Fixture' })
export class I18nDtsFixturePlugin extends BasePlugin {}
`,
		})

		const dtsCacheDir = resolve(fixture.path, '.pluxel/plugin-artifacts/dts')
		const dtsOutputPath = resolve(fixture.path, 'dist/index.d.mts')
		const packConfig: UserConfig = {
			entry: { index: 'src/index.ts' },
			dts: true,
		}

		// Build 1 on clean tree (no pre-existing .pluxel/i18n/) populates both i18n and DTS cache.
		await runPluginPack(fixture.path, packConfig)
		expect(await readFile(dtsOutputPath, 'utf8')).toContain('name:')
		const rawFirstEntries = await readdir(dtsCacheDir)
		const entriesAfterFirst = rawFirstEntries.filter((name) => name.endsWith('.json'))
		expect(entriesAfterFirst).toHaveLength(1)

		// Build 2 with unchanged messages must HIT the same DTS cache entry (no second entry created).
		await runPluginPack(fixture.path, packConfig)
		const rawSecondEntries = await readdir(dtsCacheDir)
		const entriesAfterSecond = rawSecondEntries.filter((name) => name.endsWith('.json'))
		expect(entriesAfterSecond).toEqual(entriesAfterFirst)

		// Build 3 after editing messages/en.json must invalidate DTS cache and emit updated param type.
		await writeFile(
			resolve(fixture.path, 'messages/en.json'),
			JSON.stringify({ hello: 'Hello {count}' }),
			'utf8',
		)
		await runPluginPack(fixture.path, packConfig)
		const updatedDts = await readFile(dtsOutputPath, 'utf8')
		expect(updatedDts).toContain('count:')
		expect(updatedDts).not.toContain('name:')
	}, 60_000)

	it('honors tsconfig emitDecoratorMetadata and explicit transform overrides in direct pluginPackage builds', async () => {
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
						types: [],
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

		const inheritedConflicts: string[] = []
		const inherited = await build({
			config: false,
			report: false,
			logLevel: 'silent',
			cwd: fixture.path,
			entry: { index: 'src/index.ts' },
			minify: false,
			inputOptions: {
				onLog(level, log, defaultHandler) {
					if (log.code === 'CONFIGURATION_FIELD_CONFLICT') {
						inheritedConflicts.push(log.message)
					}
					defaultHandler(level, log)
				},
			},
			plugins: [pluginPackage({ root: fixture.path, log: () => {}, workbench: false })],
		})
		await Promise.all(inherited.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const inheritedJs = await readFile(resolve(fixture.path, 'dist/index.mjs'), 'utf8')
		expect(inheritedJs).toContain('design:paramtypes')
		expect(inheritedJs).toContain('__setPluginDefinition')
		expect(inheritedConflicts).toEqual([])

		const overrideConflicts: string[] = []
		const overridden = await build({
			config: false,
			report: false,
			cwd: fixture.path,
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
			plugins: [pluginPackage({ root: fixture.path, log: () => {}, workbench: false })],
		})
		await Promise.all(overridden.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const overriddenJs = await readFile(resolve(fixture.path, 'dist/index.mjs'), 'utf8')
		expect(overriddenJs).not.toContain('design:paramtypes')
		expect(overriddenJs).toContain('__setPluginDefinition')
		expect(overrideConflicts).toHaveLength(1)
		expect(overrideConflicts[0]).toContain('compilerOptions.emitDecoratorMetadata')
	}, 60_000)
})
