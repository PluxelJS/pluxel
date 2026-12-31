import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build, defineConfig, type UserConfig } from 'vite-plus/pack'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'pathe'
import { lazyPackPlugins, pluginPackage } from '../src/index'
import { createPluginBuildPipeline } from '../src/tsdown/pipeline'
import { runRules } from '../src/cli/rules'

const toolchainRequire = createRequire(import.meta.url)
const reactExportNames = Object.keys(toolchainRequire('react')).filter((name) => name !== 'default')
const fixtureRuns = new Set<Promise<unknown>>()

afterEach(async () => {
	// A test timeout does not cancel its native build. Restore cwd and release the fixture
	// after that build settles before allowing another test to enter its own cwd.
	await Promise.allSettled(fixtureRuns)
}, 120_000)

async function runPluginPack(projectRoot: string, config: UserConfig = {}): Promise<void> {
	const result = await build({
		config: false,
		report: false,
		logLevel: 'silent',
		cwd: projectRoot,
		entry: 'src/index.ts',
		...config,
		plugins: [
			...(Array.isArray(config.plugins) ? config.plugins : config.plugins ? [config.plugins] : []),
			pluginPackage({ root: projectRoot, log: () => {} }),
		],
	})
	await Promise.all(result.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
}

function fixturePackage(name: string, version: string, exports: readonly string[]) {
	return {
		[`node_modules/${name}/package.json`]: JSON.stringify({
			name,
			version,
			type: 'module',
			exports: {
				...Object.fromEntries(
					exports.map((subpath) => [subpath, subpath === '.' ? './index.js' : `${subpath}.js`]),
				),
				'./package.json': './package.json',
			},
		}),
		...Object.fromEntries(
			exports.map((subpath) => [
				`node_modules/${name}/${subpath === '.' ? 'index.js' : `${subpath.slice(2)}.js`}`,
				'export {}\n',
			]),
		),
	}
}

const basicFixture = {
	...fixturePackage('@pluxel/core', '1.1.0', ['.']),
	...fixturePackage('pluxel-plugin-alpha', '1.0.0', ['.']),
	...fixturePackage('pluxel-plugin-beta', '0.5.0', ['.']),
	'node_modules/@pluxel/core/index.d.ts': `
export interface PluginInit {
 optional<T>(ref:{readonly type?:T}):T|undefined
}
export declare class BasePlugin {
 protected init(init: PluginInit): void
 protected readonly $use: { part<T extends object>(part:Function & {readonly prototype:T}):T }
}
export declare class PluginPart<Owner extends BasePlugin> extends BasePlugin {}
export declare function definePluginRef<T>():{readonly type?:T}
export declare function Plugin(options?:unknown):ClassDecorator
`,
	'node_modules/pluxel-plugin-alpha/index.d.ts':
		"import {BasePlugin} from '@pluxel/core'; export declare class AlphaPlugin extends BasePlugin {}\n",
	'node_modules/pluxel-plugin-beta/index.d.ts':
		"import {BasePlugin} from '@pluxel/core'; export declare class BetaPlugin extends BasePlugin {}\n",
	'package.json': JSON.stringify(
		{
			name: 'pluxel-cli-build-fixture',
			version: '1.0.0',
			type: 'module',
			exports: {
				'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
			},
			devDependencies: {
				'pluxel-plugin-beta': '^0.5.0',
			},
			peerDependencies: {
				'@pluxel/core': '^1.1.0',
				'pluxel-plugin-alpha': '^1.0.0',
				'pluxel-plugin-beta': '^0.5.0',
				'pluxel-plugin-stale': '^9.0.0',
			},
			peerDependenciesMeta: {
				'pluxel-plugin-beta': { optional: true },
				'pluxel-plugin-stale': { optional: true },
			},
			optionalDependencies: {},
			pluxel: {
				pluginPackages: {
					'pluxel-plugin-alpha': 'required',
					'pluxel-plugin-beta': 'optional',
				},
			},
		},
		null,
		2,
	),
	'tsconfig.json': JSON.stringify(
		{
			compilerOptions: {
				target: 'ES2020',
				module: 'ESNext',
				moduleResolution: 'Bundler',
				strict: false,
				declaration: false,
				types: [],
				allowSyntheticDefaultImports: true,
				esModuleInterop: true,
			},
			include: ['src'],
		},
		null,
		2,
	),
	'src/index.ts': [
		"import { BasePlugin, definePluginRef, Plugin, PluginPart } from '@pluxel/core'",
		"import { AlphaPlugin } from 'pluxel-plugin-alpha'",
		"import type { AlphaPlugin as OptionalAlphaPlugin } from 'pluxel-plugin-alpha'",
		"import type { BetaPlugin } from 'pluxel-plugin-beta'",
		'',
		'const Alpha = definePluginRef<OptionalAlphaPlugin>()',
		'const Beta = definePluginRef<BetaPlugin>()',
		'class AlphaPart extends PluginPart<FixturePlugin> {',
		'  constructor(readonly alpha: AlphaPlugin) { super() }',
		'  init(init) { init.optional(Alpha) }',
		'}',
		"@Plugin({ displayName: 'FixturePlugin' })",
		'export class FixturePlugin extends BasePlugin {',
		'  readonly first = this.$use.part(AlphaPart)',
		'  readonly second = this.$use.part(AlphaPart)',
		'  init(init) { init.optional(Beta) }',
		'}',
		'',
	].join('\n'),
} satisfies Record<string, string>

const buildFixtures = {
	basic: basicFixture,
	// Minimal @Plugin() fixture (zero external plugin deps) for tests that never inspect dist/control/.
	basicModule: {
		...basicFixture,
		'package.json': JSON.stringify(
			{
				name: 'pluxel-cli-build-fixture',
				version: '1.0.0',
				type: 'module',
				exports: {
					'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
				},
				peerDependencies: { '@pluxel/core': '^1.1.0' },
				pluxel: {},
			},
			null,
			2,
		),
		'src/index.ts':
			"import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin() export class MinimalPlugin extends BasePlugin {}\nexport const fixtureValue = 42\n",
	},
	runtimeUi: {
		...fixturePackage('react', '19.3.1', ['.', './jsx-runtime', './jsx-dev-runtime']),
		...fixturePackage('react-dom', '19.3.1', ['.', './client']),
		// Shared export analysis inspects the toolchain's real Bridge and its React imports.
		'node_modules/react/index.js': reactExportNames
			.map((name) => `export const ${name} = 'must-not-bundle-react-${name}'`)
			.join('\n'),
		'node_modules/react/index.d.ts': reactExportNames
			.map((name) => `export declare const ${name}: string`)
			.join('\n'),
		...fixturePackage('@mantine/core', '9.9.2', ['.']),
		...fixturePackage('@mantine/hooks', '9.9.2', ['.']),
		...fixturePackage('@pluxel/workbench', '0.1.0', [
			'.',
			'./client',
			'./react',
			'./mantine',
			'./internal/react',
		]),
		...fixturePackage('@pluxel/core', '1.0.0', ['.']),
		...fixturePackage('@pluxel/host', '1.0.0', ['.']),
		...fixturePackage('capnweb', '0.12.0', ['.']),
		'node_modules/@pluxel/core/index.js':
			'export class BasePlugin {}\nexport function Plugin() { return () => {} }\nexport function definePluginRef() { return {} }\n',
		'node_modules/@pluxel/core/index.d.ts':
			'export declare class BasePlugin { ctx: any }\nexport declare function Plugin(input?: unknown): any\nexport declare function definePluginRef<T>(): { readonly type?: T }\n',
		'node_modules/capnweb/index.js': 'export class RpcTarget {}\n',
		'node_modules/capnweb/index.d.ts':
			'export declare class RpcTarget { [Symbol.dispose](): void }\n',
		'node_modules/@pluxel/workbench/index.js': `
export class Workbench { static access = 'owner' }
export const workbench = Object.freeze({
	view: (value) => value,
	stateView: (value) => value,
	define: ({ entries }) => Object.freeze(entries),
})
`,
		'node_modules/@pluxel/workbench/index.d.ts': `
export declare class Workbench {
	static readonly access: 'owner'
	publish<Definition>(definition: Definition, bindings?: unknown): { link(key: keyof Definition, params?: Record<string, string>): unknown }
}
export declare const workbench: {
	view<Api>(value: Record<string, unknown>): unknown
	stateView<State, Api = never>(value: Record<string, unknown>): unknown
	define<const Entries extends Record<string, unknown>>(input: { owner: unknown; moduleUrl: string | URL; entries: Entries }): Readonly<Entries>
}
`,
		'node_modules/@pluxel/workbench/internal/react.js': `
export function createWorkbenchBridge(identity, Renderer) {
	return Object.freeze({ identity, Renderer })
}
`,
		'node_modules/@pluxel/workbench/internal/react.d.ts':
			'export declare function createWorkbenchBridge(identity: unknown, Renderer: unknown): unknown\n',
		'package.json': JSON.stringify(
			{
				name: 'pluxel-cli-build-fixture-runtime-ui',
				version: '1.0.0',
				type: 'module',
				dependencies: {
					'@mantine/core': '9.9.2',
					'@mantine/hooks': '9.9.2',
					'@pluxel/workbench': '0.1.0',
					react: '19.3.1',
					'react-dom': '19.3.1',
				},
				peerDependencies: { '@pluxel/core': '^1.0.0', capnweb: '0.12.0' },
				devDependencies: { '@pluxel/host': '1.0.0', capnweb: '0.12.0' },
				exports: {
					'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
				},
			},
			null,
			2,
		),
		'package-lock.json': JSON.stringify({ lockfileVersion: 3 }),
		'tsconfig.json': JSON.stringify(
			{
				compilerOptions: {
					target: 'ES2020',
					module: 'ESNext',
					moduleResolution: 'Bundler',
					strict: false,
					declaration: false,
					allowSyntheticDefaultImports: true,
					esModuleInterop: true,
				},
				include: ['src'],
			},
			null,
			2,
		),
		'src/index.ts': [
			"import { BasePlugin, Plugin, definePluginRef } from '@pluxel/core'",
			"import { RpcTarget } from 'capnweb'",
			"import { Workbench, workbench } from '@pluxel/workbench'",
			'',
			'const RuntimeUiFixtureRef = definePluginRef<RuntimeUiFixturePlugin>()',
			"const first = './ui/index.ts'",
			"const second = './ui/second.ts'",
			'export const DemoWorkbench = workbench.define({',
			'	owner: RuntimeUiFixtureRef,',
			'	moduleUrl: import.meta.url,',
			'	entries: {',
			'		first: workbench.view<any>({ renderer: first, placement: { kind: "tab" } }),',
			'		second: workbench.view<any>({ renderer: second, placement: { kind: "tab" } }),',
			'	},',
			'})',
			'',
			"@Plugin({ displayName: 'RuntimeUiFixturePlugin' })",
			'export class RuntimeUiFixturePlugin extends BasePlugin {',
			'\tinit() {',
			'\t\tthis.ctx.service(Workbench).publish(DemoWorkbench, {',
			'\t\t\tfirst: () => new RpcTarget(),',
			'\t\t\tsecond: () => new RpcTarget(),',
			'\t\t})',
			'\t}',
			'}',
		].join('\n'),
		'src/ui/index.ts': [
			"export const UI_ONLY_MARKER = '__PLUXEL_UI_ONLY_MARKER__'",
			'export default function First() { return UI_ONLY_MARKER }',
			'',
		].join('\n'),
		'src/ui/second.ts': [
			"export const SECOND_UI_ONLY_MARKER = '__PLUXEL_SECOND_UI_ONLY_MARKER__'",
			'export default function Second() { return SECOND_UI_ONLY_MARKER }',
			'',
		].join('\n'),
	},
} satisfies Record<string, Record<string, string>>

function withBuildFixture<T>(
	source: keyof typeof buildFixtures | Record<string, string>,
	run: (dir: string) => Promise<T>,
) {
	const completion = (async () => {
		await using fixture = await createDiskFixture(
			typeof source === 'string' ? buildFixtures[source] : source,
		)
		const originalCwd = process.cwd()
		try {
			process.chdir(fixture.path)
			return await run(fixture.path)
		} finally {
			process.chdir(originalCwd)
		}
	})()
	fixtureRuns.add(completion)
	return completion.finally(() => fixtureRuns.delete(completion))
}

describe('plugin package build', () => {
	it('preserves the authored manifest and emits control materials with user build overrides', async () => {
		await withBuildFixture('basic', async (fixtureDir) => {
			const packageJsonPath = resolve(fixtureDir, 'package.json')
			const original = await readFile(packageJsonPath, 'utf8')
			await runPluginPack(fixtureDir, {
				entry: 'src/index.ts',
				format: ['esm', 'cjs'],
				dts: false,
				sourcemap: false,
				clean: true,
				deps: { neverBundle: true },
				onSuccess: () => writeFile(resolve(fixtureDir, 'user-success.txt'), 'ok'),
			})
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
			expect(await readFile(resolve(fixtureDir, 'user-success.txt'), 'utf8')).toBe('ok')
			expect(await readFile(resolve(fixtureDir, 'dist/index.mjs'), 'utf8')).toMatch(
				/from\s*["']@pluxel\/core["']/,
			)
			expect(await readFile(resolve(fixtureDir, 'dist/control/manifest.json'), 'utf8')).toContain(
				'pluxel-cli-build-fixture',
			)
			expect(
				await stat(resolve(fixtureDir, '.pluxel/workbench-build')).catch((): null => null),
			).toBeNull()
			const messages = await runRules({
				packageJsonPath,
				artifactRoot: 'dist',
				workbenchArtifacts: true,
				control: true,
				pluginUsages: new Map([
					['pluxel-plugin-alpha', 'required'],
					['pluxel-plugin-beta', 'optional'],
				]),
			})
			expect(messages).toEqual(
				expect.arrayContaining([
					expect.stringContaining('pluxel.artifactRoot'),
					expect.stringContaining('pluxel.control'),
				]),
			)
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it('composes an authored tsdown config with hook input options, deps, plugins, and lifecycle hooks', async () => {
		await using fixture = await createDiskFixture({
			...buildFixtures.basicModule,
			...fixturePackage('extra-dep', '1.0.0', ['.']),
			...fixturePackage('@pluxel/extra-fixture', '1.0.0', ['.']),
			'node_modules/extra-dep/index.js': "export const extra = 'bundled-extra'",
			'node_modules/extra-dep/index.d.ts': 'export declare const extra: string',
			'node_modules/@pluxel/extra-fixture/index.js': "export const peer = 'bundled-peer'",
			'node_modules/@pluxel/extra-fixture/index.d.ts': 'export declare const peer: string',
			'src/index.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
import { extra } from 'extra-dep'
import { peer } from '@pluxel/extra-fixture'
declare const __FIXTURE_DEFINE__: string
@Plugin() export class MinimalPlugin extends BasePlugin {}
export const custom = [extra, peer, __FIXTURE_DEFINE__]
`,
		})
		const input = {
			transform: { define: { __FIXTURE_DEFINE__: '"retained-define"' } },
		}
		const userPlugin = {
			name: 'fixture:transform',
			transform(code: string, id: string) {
				if (id !== resolve(fixture.path, 'src/index.ts')) return null
				return `${code}\nexport const callerPlugin = 'retained-plugin'`
			},
		}
		const prepare = vi.fn()
		const done = vi.fn()
		const { bundles } = await build({
			...defineConfig({
				cwd: fixture.path,
				entry: 'src/index.ts',
				dts: false,
				plugins: [pluginPackage({ log: () => {} }), userPlugin],
				deps: {
					neverBundle: ['extra-dep'],
					alwaysBundle: ['unused-caller-dependency'],
					onlyBundle: [],
				},
				inputOptions: (options) => ({
					...options,
					transform: { ...options.transform, ...input.transform },
				}),
				hooks(hooks) {
					hooks.hook('build:prepare', prepare)
					hooks.hook('build:done', done)
					hooks.hook('build:before', ({ buildOptions, options }) => {
						expect(buildOptions.transform?.decorator?.legacy).toBe(true)
						expect(options.deps.alwaysBundle?.('unused-caller-dependency', '')).toBe(true)
						expect(options.deps.onlyBundle).toEqual([])
					})
				},
			}),
			config: false,
		})
		try {
			const output = await readFile(resolve(fixture.path, 'dist/index.mjs'), 'utf8')
			expect(output).toMatch(/from\s*["']@pluxel\/extra-fixture["']/)
			expect(output).toMatch(/from\s*["']extra-dep["']/)
			expect(output).toContain('retained-define')
			expect(output).toContain('retained-plugin')
			expect(prepare).toHaveBeenCalledOnce()
			expect(done).toHaveBeenCalledOnce()
		} finally {
			await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		}
	}, 30_000)

	it('preflights a direct package preset before cleaning output or executing build hooks', async () => {
		await using fixture = await createDiskFixture({
			...buildFixtures.basicModule,
			'dist/previous.mjs': 'old successful build',
			'tests/unmarked.ts': [
				"import { BasePlugin } from '@pluxel/core'",
				`// oxlint-${'disable-next-line'} pluxel/plugin-declaration`,
				'export class Missing extends BasePlugin {}',
			].join('\n'),
		})
		const buildPrepare = vi.fn()
		await expect(
			build({
				plugins: [pluginPackage({ root: fixture.path, log: () => {} })],
				config: false,
				entry: 'src/index.ts',
				dts: false,
				hooks: { 'build:prepare': buildPrepare },
			}),
		).rejects.toThrow(/unmarked\.ts:3:\d+ \[pluxel\/plugin-declaration\]/)
		expect(buildPrepare).not.toHaveBeenCalled()
		expect(await readFile(resolve(fixture.path, 'dist/previous.mjs'), 'utf8')).toBe(
			'old successful build',
		)
	})

	it('audits imports the caller adds to final chunks and blocks success hooks', async () => {
		await using fixture = await createDiskFixture(buildFixtures.basicModule)
		const onSuccess = vi.fn()
		const buildDone = vi.fn()
		await expect(
			build({
				plugins: [
					pluginPackage({ root: fixture.path, log: () => {} }),
					{
						name: 'fixture:emit-incompatible-target',
						generateBundle: {
							order: 'post',
							handler(_, bundle) {
								for (const chunk of Object.values(bundle))
									if (chunk.type === 'chunk') chunk.code += "\nimport 'cloudflare:workers';"
							},
						},
					},
				],
				config: false,
				entry: 'src/index.ts',
				dts: false,
				hooks(hooks) {
					hooks.hook('build:done', buildDone)
				},
				onSuccess,
			}),
		).rejects.toThrow(
			/Generated output requires pluxel.targets:[\s\S]*index\.mjs → cloudflare:workers/,
		)
		expect(buildDone).not.toHaveBeenCalled()
		expect(onSuccess).not.toHaveBeenCalled()
	})

	it('fails a direct build when post-write build:done metadata validation rejects and blocks caller hooks', async () => {
		await using fixture = await createDiskFixture(buildFixtures.basicModule)
		const onSuccess = vi.fn()
		const buildDone = vi.fn()
		await expect(
			build({
				plugins: [
					pluginPackage({ root: fixture.path, log: () => {}, workbench: false }),
					{
						name: 'fixture:corrupt-manifest-after-write',
						async writeBundle() {
							const pkg = JSON.parse(await readFile(resolve(fixture.path, 'package.json'), 'utf8'))
							pkg.exports['./control'] = './author.mjs'
							await writeFile(resolve(fixture.path, 'package.json'), JSON.stringify(pkg))
						},
					},
				],
				config: false,
				entry: 'src/index.ts',
				dts: false,
				hooks: { 'build:done': buildDone },
				onSuccess,
			}),
		).rejects.toThrow(/belongs to the author/)
		const output = await stat(resolve(fixture.path, 'dist/index.mjs'))
		expect(output.isFile()).toBe(true)
		expect(buildDone).not.toHaveBeenCalled()
		expect(onSuccess).not.toHaveBeenCalled()
	}, 30_000)

	it('rejects and recovers a watched dependency across missing target exports and malformed manifests', async () => {
		const pkg = JSON.parse(buildFixtures.basicModule['package.json'])
		const dependency = 'fixture-conditional-runtime'
		pkg.dependencies = { [dependency]: '1.0.0' }
		pkg.pluxel.targets = ['embedded']
		const good = JSON.stringify({
			name: dependency,
			exports: { types: './index.d.ts', default: './index.js' },
		})
		const badMissingEntry = JSON.stringify({
			name: dependency,
			exports: { types: './index.d.ts', node: './index.js' },
		})
		const badMalformed = '{"name":'
		const depManifest = `node_modules/${dependency}/package.json`
		await using fixture = await createDiskFixture({
			...buildFixtures.basicModule,
			'package.json': JSON.stringify(pkg),
			'src/index.ts': `import '${dependency}'\n${buildFixtures.basicModule['src/index.ts']}`,
			[depManifest]: good,
			[`node_modules/${dependency}/index.js`]: 'export {}',
			[`node_modules/${dependency}/index.d.ts`]: 'export {}',
		})
		const script = `
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))}
import { pluginPackage } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url))}
let first = Promise.withResolvers()
let nextFailure = Promise.withResolvers()
let nextRecovery = Promise.withResolvers()
let expectedError = /embedded \\(missing-entry\\)/
let builds = 0
let configurations = 0
let invalidations = 0
const errors = []
const logger = {
  level: 'info',
  info() {}, warn() {}, warnOnce() {}, success() {}, clearScreen() {},
  error(error) {
    console.error(error)
    const message = String(error)
    errors.push(message)
    if (configurations >= 2 && expectedError.test(message)) nextFailure.resolve()
  },
}
const manifest = ${JSON.stringify(depManifest)}
const config = {
  plugins: [pluginPackage({log() {}})],
  inputOptions: {
    watch: { onInvalidate(file) { if (file.endsWith('package.json')) invalidations++ } },
  },
  config: false, watch: true, entry: 'src/index.ts', dts: false,
  deps: { neverBundle: true },
  customLogger: logger,
  hooks: {
    'build:before'() { configurations++ },
    'build:done'() {
      builds++
      if (builds === 1) first.resolve()
      else nextRecovery.resolve()
    },
  },
}
let handle = await build(config)
await first.promise
await handle.watch.close()
const before = await readFile('dist/index.mjs', 'utf8')
await writeFile(manifest, ${JSON.stringify(badMissingEntry)})
await assert.rejects(build(config), /embedded.*missing-entry/)
assert.equal(await readFile('dist/index.mjs', 'utf8'), before)
assert.equal(invalidations, 0)
await writeFile(manifest, ${JSON.stringify(good)})
first = Promise.withResolvers()
configurations = 0
builds = 0
handle = await build(config)
await first.promise

// 1. Missing target export fails watch build and recovers when restored.
const settle = () => new Promise(resolve => setTimeout(resolve, 100))
expectedError = /embedded \\(missing-entry\\)/
await writeFile(manifest, ${JSON.stringify(badMissingEntry)})
await nextFailure.promise
await settle()
await writeFile(manifest, ${JSON.stringify(good)})
await nextRecovery.promise
assert.equal(builds, 2)

// 2. Malformed manifest fails watch build and recovers when restored.
await settle()
nextFailure = Promise.withResolvers()
nextRecovery = Promise.withResolvers()
expectedError = /embedded \\(missing-entry\\)|Cannot read package manifest/
await writeFile(manifest, ${JSON.stringify(badMalformed)})
await nextFailure.promise
await settle()
await writeFile(manifest, ${JSON.stringify(good)})
await nextRecovery.promise
assert.equal(builds, 3)
assert.ok(configurations >= 5)
assert.ok(invalidations >= 4)
assert.ok(errors.some(message => message.includes(${JSON.stringify(dependency)})))
await handle.watch.close()
process.stdout.write('recovered\\n', () => process.exit(0))
`
		const result = await promisify(execFile)(
			process.execPath,
			[
				'--import',
				import.meta.resolve('tsx'),
				'--conditions=@pluxel/source',
				'--input-type=module',
				'-e',
				script,
			],
			{ cwd: fixture.path, timeout: 30_000 },
		)
		expect(result.stdout).toContain('recovered')
	}, 45_000)

	it('checks Core peer ownership before compiling control materials', async () => {
		await withBuildFixture('basic', async (fixtureDir) => {
			const packageJsonPath = resolve(fixtureDir, 'package.json')
			const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
			delete pkg.peerDependencies['@pluxel/core']
			pkg.devDependencies['@pluxel/core'] = '^1.1.0'
			const original = JSON.stringify(pkg)
			await writeFile(packageJsonPath, original)
			await expect(runPluginPack(fixtureDir)).rejects.toThrow(/peerDependencies\.@pluxel\/core/)
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it('checks authored control export ownership before compiling', async () => {
		await withBuildFixture('basic', async (fixtureDir) => {
			const packageJsonPath = resolve(fixtureDir, 'package.json')
			const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
			pkg.exports['./control'] = './author-control.mjs'
			await writeFile(resolve(fixtureDir, 'author-control.mjs'), 'export const author = true\n')
			const original = `${JSON.stringify(pkg, null, '\t')}\n`
			await writeFile(packageJsonPath, original)
			await expect(runPluginPack(fixtureDir)).rejects.toThrow(/belongs to the author/)
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it('lowers one direct Workbench definition into one multi-expose MF producer', async () => {
		await withBuildFixture('runtimeUi', async (fixtureDir) => {
			await runPluginPack(fixtureDir, { minify: false })

			const output = await readFile(resolve(fixtureDir, 'dist/index.mjs'), 'utf-8')
			expect(output).toContain('this.ctx.service(Workbench).publish')
			expect(output).toContain('@pluxel/workbench')
			expect(output).not.toContain('__PLUXEL_UI_ONLY_MARKER__')
			expect(output).not.toContain('__PLUXEL_SECOND_UI_ONLY_MARKER__')
			const workbenchRoot = resolve(fixtureDir, 'dist/workbench')
			const inventory = JSON.parse(
				await readFile(resolve(workbenchRoot, 'pluxel-workbench-producers.json'), 'utf-8'),
			) as {
				producers: readonly {
					artifactRoot: string
					plan: { producer: string; buildRevision: string; entries: readonly unknown[] }
				}[]
			}
			expect(inventory.producers).toHaveLength(1)
			expect(inventory.producers[0]?.plan.producer).toMatch(/^pluxel_workbench_[a-f0-9]{32}$/)
			expect(inventory.producers[0]?.plan.entries).toHaveLength(2)
			const firstProducer = inventory.producers[0]!
			const files = await readdir(workbenchRoot, { recursive: true })
			expect(files.filter((file) => String(file).endsWith('mf-manifest.json'))).toHaveLength(1)
			expect(files.filter((file) => String(file).endsWith('remoteEntry.js'))).toHaveLength(1)
			expect(files.some((file) => String(file).endsWith('.map'))).toBe(false)
			const jsFiles = files.filter((file) => String(file).endsWith('.js')).map(String)
			const uiOutput = await Promise.all(
				jsFiles.map((file) => readFile(resolve(workbenchRoot, file), 'utf-8')),
			)
			expect(uiOutput.join('\n')).toContain('__PLUXEL_UI_ONLY_MARKER__')
			expect(uiOutput.join('\n')).toContain('__PLUXEL_SECOND_UI_ONLY_MARKER__')

			await runPluginPack(fixtureDir)

			expect(await readFile(resolve(fixtureDir, 'dist/index.mjs'), 'utf-8')).not.toContain(
				'__PLUXEL_UI_ONLY_MARKER__',
			)
			const repeatedInventory = JSON.parse(
				await readFile(resolve(workbenchRoot, 'pluxel-workbench-producers.json'), 'utf-8'),
			) as typeof inventory
			expect(repeatedInventory.producers).toEqual([firstProducer])
			const repeatedManifest = await stat(
				resolve(fixtureDir, 'dist', firstProducer.artifactRoot, 'mf-manifest.json'),
			)
			expect(repeatedManifest.isFile()).toBe(true)
		})
	}, 120_000)

	it('enforces explicit pack.entry, rejects pack.exports, deprecated keys, missing @pluxel/hmr entry, and outDir mismatch', async () => {
		await withBuildFixture('basicModule', async (fixtureDir) => {
			await expect(
				build({
					config: false,
					report: false,
					logLevel: 'silent',
					cwd: fixtureDir,
					plugins: [pluginPackage({ root: fixtureDir, log: () => {} })],
				}),
			).rejects.toThrow(/pack\.entry must be declared explicitly/)

			await expect(
				runPluginPack(fixtureDir, {
					entry: 'src/index.ts',
					exports: true,
				}),
			).rejects.toThrow(/pack\.exports must not be enabled/)

			await expect(
				runPluginPack(fixtureDir, {
					entry: 'src/index.ts',
					external: ['pluxel-plugin-alpha'],
				} as UserConfig),
			).rejects.toThrow(/deprecated tsdown option `external`/)

			const packageJsonPath = resolve(fixtureDir, 'package.json')
			const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8'))
			pkg.pluxel = { ...pkg.pluxel, artifactRoot: 'dist' }
			await writeFile(packageJsonPath, JSON.stringify(pkg, null, 2))
			await expect(
				runPluginPack(fixtureDir, {
					entry: 'src/index.ts',
					outDir: 'custom-out',
				}),
			).rejects.toThrow(/does not match package\.json pluxel\.artifactRoot/)

			pkg.exports['./extra'] = { '@pluxel/hmr': './src/extra.ts', default: './dist/extra.mjs' }
			await writeFile(resolve(fixtureDir, 'src/extra.ts'), 'export const extra = 1\n')
			await writeFile(packageJsonPath, JSON.stringify(pkg, null, 2))
			await expect(
				runPluginPack(fixtureDir, {
					entry: ['src/index.ts'],
				}),
			).rejects.toThrow(/exports "\.\/extra" \(src\/extra\.ts\), which is missing from pack\.entry/)
		})
	}, 30_000)

	it('preserves lazyPackPlugins pre/post ordering relative to pluginPackage and rejects nested tsdownConfig', async () => {
		await withBuildFixture('basicModule', async (fixtureDir) => {
			const order: string[] = []
			let preCode: string | undefined
			let postCode: string | undefined
			const result = await build({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: fixtureDir,
				entry: 'src/index.ts',
				minify: false,
				plugins: [
					lazyPackPlugins(async () => ({
						name: 'test:pre-lazy',
						transform(code, id) {
							if (id.endsWith('src/index.ts')) {
								order.push('pre')
								preCode = code
							}
							return null
						},
					})),
					pluginPackage({ root: fixtureDir, log: () => {}, workbench: false }),
					lazyPackPlugins(async () => ({
						name: 'test:post-lazy',
						transform(code, id) {
							if (id.endsWith('src/index.ts')) {
								order.push('post')
								postCode = code
							}
							return null
						},
					})),
				],
			})
			await Promise.all(result.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
			expect(order).toEqual(['pre', 'post'])
			expect(preCode).not.toContain('__setPluginDefinition')
			expect(postCode).toContain('__setPluginDefinition')

			await expect(
				build({
					config: false,
					report: false,
					logLevel: 'silent',
					cwd: fixtureDir,
					entry: 'src/index.ts',
					plugins: [
						lazyPackPlugins(() => ({
							name: 'test:invalid-nested-config',
							tsdownConfig() {},
						})),
					],
				}),
			).rejects.toThrow(/defines tsdownConfig, which cannot run inside lazyPackPlugins/)
		})
	}, 30_000)

	it('rejects decorator syntax introduced by caller-supplied output plugins', async () => {
		await withBuildFixture(
			{
				'package.json': JSON.stringify({ name: 'output-guard-fixture', type: 'module' }),
				'src/index.ts': 'export const answer = 42',
			},
			async (fixtureDir) => {
				const { inputOptions, plugins } = createPluginBuildPipeline({
					root: fixtureDir,
					workbench: false,
					additionalPlugins: [
						{
							name: 'fixture:invalid-output',
							generateBundle(_, bundle) {
								for (const item of Object.values(bundle)) {
									if (item.type === 'chunk') item.code += '\n@Plugin() class InvalidOutput {}'
								}
							},
						},
					],
				})
				await expect(
					build({
						cwd: fixtureDir,
						entry: 'src/index.ts',
						config: false,
						inputOptions,
						plugins,
					}),
				).rejects.toThrow('still contains decorator syntax')
			},
		)
	})
})
