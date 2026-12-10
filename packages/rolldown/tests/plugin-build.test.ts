import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { build, defineConfig } from 'vite-plus/pack'
import { createDiskFixture as createMemoryFixture } from '@pluxel/test/fixtures'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'pathe'
import { pluginPackage } from '../src/index'
import { resolveBuildContext } from '../src/tsdown/config'
import type { BuildRuntimeConfig } from '../src/cli/types'
import { createPluginBuildPipeline } from '../src/tsdown/pipeline'
import { runWithTsdown } from '../src/internal-cli'
import { runRules } from '../src/cli/rules'

const toolchainRequire = createRequire(import.meta.url)
const reactExportNames = Object.keys(toolchainRequire('react')).filter((name) => name !== 'default')
const fixtureRuns = new Set<Promise<unknown>>()

afterEach(async () => {
	// A test timeout does not cancel its native build. Restore cwd and release the fixture
	// after that build settles before allowing another test to enter its own cwd.
	await Promise.allSettled(fixtureRuns)
}, 120_000)

const packagePlugin = (context: BuildRuntimeConfig) =>
	pluginPackage({ root: context.projectRoot, log: () => {} })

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

const buildFixtures = {
	basic: {
		...fixturePackage('@pluxel/core', '1.1.0', ['.']),
		...fixturePackage('pluxel-plugin-alpha', '1.0.0', ['.']),
		...fixturePackage('pluxel-plugin-beta', '0.5.0', ['.']),
		'node_modules/@pluxel/core/index.d.ts': `
export declare class BasePlugin {
 protected readonly plugins: { optional<T>(ref:{readonly type?:T}):T|undefined }
 protected readonly parts: { use<T extends object>(part:Function & {readonly prototype:T}):T }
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
					allowSyntheticDefaultImports: true,
					esModuleInterop: true,
				},
				include: ['src'],
			},
			null,
			2,
		),
		'tsdown.config.ts': [
			"import { writeFile } from 'node:fs/promises'",
			'export default {',
			"\tentry: 'src/index.ts',",
			"\tformat: ['esm', 'cjs'],",
			'\tdts: false,',
			'\texports: true,',
			'\tsourcemap: false,',
			'\tclean: true,',
			'\tdeps: { neverBundle: true },',
			"\tonSuccess: () => writeFile('user-success.txt', 'ok'),",
			'}',
			'',
		].join('\n'),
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
			'  init() { this.plugins.optional(Alpha) }',
			'}',
			"@Plugin({ displayName: 'FixturePlugin' })",
			'export class FixturePlugin extends BasePlugin {',
			'  readonly first = this.parts.use(AlphaPart)',
			'  readonly second = this.parts.use(AlphaPart)',
			'  init() { this.plugins.optional(Beta) }',
			'}',
			'',
		].join('\n'),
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
		...fixturePackage('@mantine/core', '9.7.4', ['.']),
		...fixturePackage('@mantine/hooks', '9.7.4', ['.']),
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
			'export class BasePlugin {}\nexport function Plugin() { return () => {} }\n',
		'node_modules/@pluxel/core/index.d.ts':
			'export declare class BasePlugin { ctx: any }\nexport declare function Plugin(input?: unknown): any\n',
		'node_modules/capnweb/index.js': 'export class RpcTarget {}\n',
		'node_modules/capnweb/index.d.ts':
			'export declare class RpcTarget { [Symbol.dispose](): void }\n',
		'node_modules/@pluxel/workbench/index.js': `
export class Workbench { static access = 'owner' }
export const workbench = Object.freeze({
	view: (value) => value,
	define: (_base, value) => Object.freeze(value),
})
`,
		'node_modules/@pluxel/workbench/index.d.ts': `
export declare class Workbench {
	static readonly access: 'owner'
	publish<Definition>(definition: Definition, bindings?: unknown): { link(key: keyof Definition, params?: Record<string, string>): unknown }
}
export declare const workbench: {
	view<Api>(value: Record<string, unknown>): unknown
	define<const Entries extends Record<string, unknown>>(base: string, value: Entries): Readonly<Entries>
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
					'@mantine/core': '9.7.4',
					'@mantine/hooks': '9.7.4',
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
		'tsdown.config.ts': [
			'export default {',
			"\tentry: 'src/index.ts',",
			"\tformat: ['esm'],",
			'\tdts: false,',
			'\tsourcemap: false,',
			'\tclean: true,',
			'}',
			'',
		].join('\n'),
		'src/index.ts': [
			"import { BasePlugin, Plugin } from '@pluxel/core'",
			"import { RpcTarget } from 'capnweb'",
			"import { Workbench, workbench } from '@pluxel/workbench'",
			'',
			"const first = './ui/index.ts'",
			"const second = './ui/second.ts'",
			'export const DemoWorkbench = workbench.define(import.meta.url, {',
			'	first: workbench.view<any>({ renderer: first, placement: { kind: "tab" } }),',
			'	second: workbench.view<any>({ renderer: second, placement: { kind: "tab" } }),',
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
		await using fixture = await createMemoryFixture(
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
			const runtime = await resolveBuildContext({})
			expect(runtime.projectRoot).toBe(fixtureDir)
			expect(runtime.packageJsonPath).toBe(resolve(fixtureDir, 'package.json'))
			const original = await readFile(runtime.packageJsonPath, 'utf8')
			await runWithTsdown({
				context: runtime,
				log: () => {},
				packagePlugin: packagePlugin(runtime),
			})
			expect(await readFile(runtime.packageJsonPath, 'utf8')).toBe(original)
			expect(await readFile(resolve(fixtureDir, 'user-success.txt'), 'utf8')).toBe('ok')
			expect(await readFile(resolve(fixtureDir, 'dist/index.mjs'), 'utf8')).toMatch(
				/from ["']@pluxel\/core["']/,
			)
			expect(await readFile(resolve(fixtureDir, 'dist/control/manifest.json'), 'utf8')).toContain(
				'pluxel-cli-build-fixture',
			)
			expect(
				await stat(resolve(fixtureDir, '.pluxel/workbench-build')).catch((): null => null),
			).toBeNull()
			const messages = await runRules({
				packageJsonPath: runtime.packageJsonPath,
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
			expect(await readFile(runtime.packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it.each(['object', 'hook'] as const)(
		'composes an authored tsdown config with %s input options',
		async (inputKind) => {
			await using fixture = await createMemoryFixture({
				...buildFixtures.basic,
				...fixturePackage('extra-dep', '1.0.0', ['.']),
				...fixturePackage('@pluxel/extra-fixture', '1.0.0', ['.']),
				'node_modules/extra-dep/index.js': "export const extra = 'bundled-extra'",
				'node_modules/extra-dep/index.d.ts': 'export declare const extra: string',
				'node_modules/@pluxel/extra-fixture/index.js': "export const peer = 'bundled-peer'",
				'node_modules/@pluxel/extra-fixture/index.d.ts': 'export declare const peer: string',
				'src/index.ts': `${buildFixtures.basic['src/index.ts']}
import { extra } from 'extra-dep'
import { peer } from '@pluxel/extra-fixture'
declare const __FIXTURE_DEFINE__: string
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
						neverBundle: inputKind === 'object' ? ['extra-dep'] : '/^extra-dep$/',
						alwaysBundle: ['unused-caller-dependency'],
						onlyBundle: [],
					},
					inputOptions:
						inputKind === 'object'
							? input
							: (options) => ({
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
				expect(output).toMatch(/from ["']@pluxel\/extra-fixture["']/)
				expect(output).toMatch(/from ["']extra-dep["']/)
				expect(output).toContain('retained-define')
				expect(output).toContain('retained-plugin')
				expect(prepare).toHaveBeenCalledOnce()
				expect(done).toHaveBeenCalledOnce()
			} finally {
				await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
			}
		},
		30_000,
	)

	it('preflights a direct package preset before cleaning output or executing build hooks', async () => {
		await using fixture = await createMemoryFixture({
			...buildFixtures.basic,
			'dist/previous.mjs': 'old successful build',
			'tests/unmarked.ts': [
				"import { BasePlugin } from '@pluxel/core'",
				`// oxlint-${'disable-next-line'} pluxel/plugin-base-class-requires-plugin-registration`,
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
		).rejects.toThrow(
			/unmarked\.ts:3:\d+ \[pluxel\/plugin-base-class-requires-plugin-registration\]/,
		)
		expect(buildPrepare).not.toHaveBeenCalled()
		expect(await readFile(resolve(fixture.path, 'dist/previous.mjs'), 'utf8')).toBe(
			'old successful build',
		)
	})

	it('audits imports the caller adds to final chunks and blocks success hooks', async () => {
		await using fixture = await createMemoryFixture(buildFixtures.basic)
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

	it('fails a direct build when its written Workbench output has an invalid runtime peer', async () => {
		const pkg = JSON.parse(buildFixtures.runtimeUi['package.json'])
		delete pkg.peerDependencies.capnweb
		await using fixture = await createMemoryFixture({
			...buildFixtures.runtimeUi,
			'package.json': JSON.stringify(pkg),
		})
		const onSuccess = vi.fn()
		const buildDone = vi.fn()
		await expect(
			build({
				plugins: [pluginPackage({ root: fixture.path, log: () => {} })],
				config: false,
				entry: 'src/index.ts',
				dts: false,
				hooks: { 'build:done': buildDone },
				onSuccess,
			}),
		).rejects.toThrow(/peerDependencies\.capnweb/)
		const output = await stat(resolve(fixture.path, 'dist/index.mjs'))
		expect(output.isFile()).toBe(true)
		expect(buildDone).not.toHaveBeenCalled()
		expect(onSuccess).not.toHaveBeenCalled()
	}, 120_000)

	it.each([
		{ scenario: 'missing target export', malformedManifest: false },
		{ scenario: 'unreadable dependency manifest', malformedManifest: true },
	])(
		'rejects and recovers a watched dependency with $scenario',
		async ({ malformedManifest }) => {
			const pkg = JSON.parse(buildFixtures.basic['package.json'])
			const dependency = 'fixture-conditional-runtime'
			pkg.dependencies = { [dependency]: '1.0.0' }
			pkg.pluxel.targets = ['embedded']
			const good = JSON.stringify({
				name: dependency,
				exports: { types: './index.d.ts', default: './index.js' },
			})
			const bad = malformedManifest
				? '{"name":'
				: JSON.stringify({
						name: dependency,
						exports: { types: './index.d.ts', node: './index.js' },
					})
			const depManifest = `node_modules/${dependency}/package.json`
			await using fixture = await createMemoryFixture({
				...buildFixtures.basic,
				'package.json': JSON.stringify(pkg),
				'src/index.ts': `import '${dependency}'\n${buildFixtures.basic['src/index.ts']}`,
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
const failed = Promise.withResolvers()
const recovered = Promise.withResolvers()
let builds = 0
let configurations = 0
let invalidations = 0
const errors = []
const logger = {
  level: 'info',
  info() {}, warn() {}, warnOnce() {}, success() {}, clearScreen() {},
  error(error) {
    console.error(error)
    errors.push(String(error))
    if (configurations >= 2 && /embedded \\(missing-entry\\)|Cannot read package manifest/.test(String(error))) failed.resolve()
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
      else recovered.resolve()
    },
  },
}
let handle = await build(config)
await first.promise
if (${JSON.stringify(!malformedManifest)}) {
  await handle.watch.close()
  const before = await readFile('dist/index.mjs', 'utf8')
  await writeFile(manifest, ${JSON.stringify(bad)})
  await assert.rejects(build(config), /embedded.*missing-entry/)
  assert.equal(await readFile('dist/index.mjs', 'utf8'), before)
  assert.equal(invalidations, 0)
  await writeFile(manifest, ${JSON.stringify(good)})
  first = Promise.withResolvers()
  configurations = 0
  builds = 0
  handle = await build(config)
  await first.promise
}
await writeFile(manifest, ${JSON.stringify(bad)})
await failed.promise
await writeFile(manifest, ${JSON.stringify(good)})
await recovered.promise
assert.equal(builds, 2)
assert.ok(configurations >= 3)
assert.ok(invalidations >= 2)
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
				{ cwd: fixture.path, timeout: 25_000 },
			)
			expect(result.stdout).toContain('recovered')
		},
		40_000,
	)

	it('rejects an incorrect Plugin dependency role without writing any manifest field', async () => {
		await using fixture = await createMemoryFixture({
			'package.json': buildFixtures.basic['package.json'],
		})
		const packageJsonPath = resolve(fixture.path, 'package.json')
		const manifest = JSON.parse(buildFixtures.basic['package.json'])
		delete manifest.peerDependencies['pluxel-plugin-alpha']
		manifest.dependencies = { 'pluxel-plugin-alpha': '^1.0.0' }
		const original = JSON.stringify(manifest, null, 2)
		await writeFile(packageJsonPath, original)
		await expect(
			runRules({
				packageJsonPath,
				pluginUsages: new Map([['pluxel-plugin-alpha', 'required']]),
			}),
		).rejects.toThrow(/peerDependencies\.pluxel-plugin-alpha/)
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it('reports missing control declarations without editing root or published exports', async () => {
		const original = JSON.stringify({
			name: 'control-exports',
			type: 'module',
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			exports: { types: './dist/index.d.mts', import: './dist/index.mjs' },
			publishConfig: { exports: { '.': './dist/index.mjs', './extra': './dist/extra.mjs' } },
		})
		await using fixture = await createMemoryFixture({ 'package.json': original })
		const packageJsonPath = resolve(fixture.path, 'package.json')
		const messages = await runRules({
			packageJsonPath,
			pluginUsages: new Map(),
			artifactRoot: 'dist',
			control: true,
		})
		expect(messages).toContainEqual(expect.stringContaining('./dist/control/manifest.json'))
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it('rejects an author-owned control export without rewriting the package manifest', async () => {
		const original = JSON.stringify({
			name: 'author-control',
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			exports: { '.': './dist/index.mjs', './control': './author.mjs' },
		})
		await using fixture = await createMemoryFixture({ 'package.json': original })
		const packageJsonPath = resolve(fixture.path, 'package.json')
		await expect(
			runRules({ packageJsonPath, pluginUsages: new Map(), artifactRoot: 'dist', control: true }),
		).rejects.toThrow(/belongs to the author/)
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it.each([false, true])(
		'preserves an explicitly declared Host peer with optional=%s',
		async (optional) => {
			const declaration = {
				name: 'author-host-peer',
				peerDependencies: { '@pluxel/core': '^1.1.0', '@pluxel/host': '^1.1.0' },
				peerDependenciesMeta: { '@pluxel/host': { optional } },
			}
			await using fixture = await createMemoryFixture({
				'package.json': JSON.stringify(declaration),
			})
			const packageJsonPath = resolve(fixture.path, 'package.json')
			await runRules({
				packageJsonPath,
				pluginUsages: new Map(),
				artifactRoot: 'dist',
				control: true,
			})
			const updated = JSON.parse(await readFile(packageJsonPath, 'utf8'))
			expect(updated.peerDependencies).toEqual(declaration.peerDependencies)
			expect(updated.peerDependenciesMeta).toEqual(declaration.peerDependenciesMeta)
			expect(updated).toEqual(declaration)
		},
	)

	it.each([
		{
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			peerDependenciesMeta: { '@pluxel/core': { optional: true } },
		},
		{ devDependencies: { '@pluxel/core': '^1.1.0' } },
		{ dependencies: { '@pluxel/core': '^1.1.0' } },
		{ peerDependencies: { '@pluxel/core': '^1.1.0' }, dependencies: { '@pluxel/core': '^1.1.0' } },
		{
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			optionalDependencies: { '@pluxel/core': '^1.1.0' },
		},
	])(
		'rejects undeclared or nested Core runtime ownership without writing the package: %j',
		async (fields) => {
			const original = JSON.stringify({ name: 'missing-control-core-peer', ...fields })
			await using fixture = await createMemoryFixture({ 'package.json': original })
			const packageJsonPath = resolve(fixture.path, 'package.json')
			await expect(
				runRules({ packageJsonPath, pluginUsages: new Map(), artifactRoot: 'dist', control: true }),
			).rejects.toThrow(/Invalid generated control dependency declarations/)
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
		},
	)

	it('checks Core peer ownership before compiling control materials', async () => {
		await withBuildFixture('basic', async () => {
			const runtime = await resolveBuildContext({})
			const pkg = JSON.parse(await readFile(runtime.packageJsonPath, 'utf8'))
			delete pkg.peerDependencies['@pluxel/core']
			pkg.devDependencies['@pluxel/core'] = '^1.1.0'
			const original = JSON.stringify(pkg)
			await writeFile(runtime.packageJsonPath, original)
			await expect(
				runWithTsdown({
					context: runtime,
					log: () => {},
					packagePlugin: packagePlugin(runtime),
				}),
			).rejects.toThrow(/peerDependencies\.@pluxel\/core/)
			expect(await readFile(runtime.packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it('checks authored control export ownership before compiling', async () => {
		await withBuildFixture('basic', async () => {
			const runtime = await resolveBuildContext({})
			const pkg = JSON.parse(await readFile(runtime.packageJsonPath, 'utf8'))
			pkg.exports['./control'] = './author-control.mjs'
			await writeFile(
				resolve(runtime.projectRoot, 'author-control.mjs'),
				'export const author = true\n',
			)
			const original = `${JSON.stringify(pkg, null, '\t')}\n`
			await writeFile(runtime.packageJsonPath, original)
			await expect(
				runWithTsdown({
					context: runtime,
					log: () => {},
					packagePlugin: packagePlugin(runtime),
				}),
			).rejects.toThrow(/belongs to the author/)
			expect(await readFile(runtime.packageJsonPath, 'utf8')).toBe(original)
		})
	}, 30_000)

	it('lowers one direct Workbench definition into one multi-expose MF producer', async () => {
		await withBuildFixture('runtimeUi', async (fixtureDir) => {
			const runtime = await resolveBuildContext({})

			await runWithTsdown({
				context: runtime,
				onSuccess: async () => {},
				log: () => {},
				packagePlugin: packagePlugin(runtime),
			})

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

			await runWithTsdown({
				context: runtime,
				onSuccess: async () => {},
				log: () => {},
				packagePlugin: packagePlugin(runtime),
			})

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

	it.each([
		{
			config: "{ entry: 'src/index.ts', external: ['pluxel-plugin-alpha'] }",
			message: 'tsdown user override must use deps.* keys only; found deprecated keys: external',
		},
		{
			config: "[{ entry: 'src/index.ts' }, { entry: 'src/index.ts' }]",
			message: 'tsdown override must export a single config object or async function',
		},
	])('rejects an invalid tsdown override: $config', async ({ config, message }) => {
		await withBuildFixture(
			{
				'package.json': JSON.stringify({ name: 'invalid-plugin-build', type: 'module' }),
				'tsdown.config.ts': `export default ${config}`,
				'src/index.ts': 'export const answer = 1',
			},
			async () => {
				const context = await resolveBuildContext({})
				await expect(runWithTsdown({ context, log: () => {} })).rejects.toThrow(message)
			},
		)
	})

	it('rejects decorator syntax introduced by caller-supplied output plugins', async () => {
		await withBuildFixture(
			{
				'package.json': JSON.stringify({ name: 'output-guard-fixture', type: 'module' }),
				'tsdown.config.ts': "export default { entry: 'src/index.ts', dts: false }",
				'src/index.ts': 'export const answer = 42',
			},
			async () => {
				const context = await resolveBuildContext({})
				const { inputOptions, plugins } = createPluginBuildPipeline({
					root: context.projectRoot,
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
						cwd: context.projectRoot,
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
