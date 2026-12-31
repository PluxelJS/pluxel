import { realpathSync } from 'node:fs'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { definePrebuild } from '@pluxel/core'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { build as viteBuild, createBuilder, createServer } from 'vite'
import { build as packBuild } from 'vite-plus/pack'
import { describe, expect, it } from 'vitest'
import { pluginPackage, pluxelApplication } from '../../src/index'
import { evaluateDeclarations } from '../../src/prebuild'
import { pluxelVite, type PluxelPrebuildContributor } from '../../src/vite'
import { linkPublishedWorkspacePackages } from '../_helpers/published-workspace'

describe(
	'Pluxel import.meta.pluxel OXC branch pruning and prebuild compiler contracts',
	{ timeout: 30_000 },
	() => {
		it('prunes import.meta.pluxel target and catalog branches across vp pack, vite build, vite dev, and native Node', async () => {
			await using fixture = await createDiskFixture({
				'plugin-pkg/package.json': JSON.stringify(
					{
						name: '@acme/multi-env',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						peerDependencies: {
							'@pluxel/core': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'plugin-pkg/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2024',
						module: 'ESNext',
						moduleResolution: 'bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
					include: ['src'],
				}),
				'plugin-pkg/src/index.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'

function openCatalogOnlyDiagnostic(): string {
	return 'OPEN_CATALOG_ONLY_DEAD_CODE'
}

export async function probePlatform(): Promise<string> {
	let transport = 'portable-web'
	if ((import.meta.pluxel?.target ?? 'node') === 'node') {
		const { lookup } = await import('node:dns/promises')
		transport = typeof lookup === 'function' ? 'node-dns' : 'missing'
	}
	const catalogBranch =
		(import.meta.pluxel?.catalog ?? 'open') === 'open'
			? openCatalogOnlyDiagnostic()
			: 'fixed-pruned'
	return transport + ':' + catalogBranch
}

@Plugin()
export class MultiEnvPlugin extends BasePlugin {
	async tag(): Promise<string> {
		const probed = await probePlatform()
		return probed + ':' + this.ctx.runtime.target + ':' + this.ctx.runtime.catalog
	}
}
`,
				'worker-app/package.json': JSON.stringify({
					name: 'worker-consumer',
					private: true,
					type: 'module',
				}),
				'worker-app/entry.ts': `
import { MultiEnvPlugin } from '@acme/multi-env'
import { defineApplication } from '@pluxel/host/application'
import { startWorkerHost } from '@pluxel/host/cloudflare'

const worker = await startWorkerHost(
	defineApplication(() => ({
		policy: { defaultAutoStart: true },
		plugins: [MultiEnvPlugin],
	})),
)

export async function runOnce() {
	const tasks: Promise<unknown>[] = []
	const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p) }
	const res = await worker.run({ ctx }, async (sdk) => {
		const { instance } = await sdk.plugin(MultiEnvPlugin).instance()
		return await instance.tag()
	})
	await Promise.all(tasks)
	await worker.close()
	return res
}
`,
			})

			const pluginRoot = resolve(fixture.path, 'plugin-pkg')
			const workerRoot = resolve(fixture.path, 'worker-app')
			await linkPublishedWorkspacePackages(pluginRoot, ['core'])
			await linkPublishedWorkspacePackages(workerRoot, ['core', 'host'])

			// 1. Stage 1 (`vp pack`): emits a single target-neutral `dist/index.mjs` with zero target warnings
			const packLogs: string[] = []
			const packResult = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: pluginRoot,
				entry: ['src/index.ts'],
				plugins: [pluginPackage({ root: pluginRoot, log: (msg) => packLogs.push(String(msg)) })],
			})
			await Promise.all(packResult.bundles.map((b) => b[Symbol.asyncDispose]()))
			expect(packLogs.filter((msg) => msg.includes('Warning:'))).toEqual([])

			const builtIndexPath = resolve(pluginRoot, 'dist/index.mjs')
			const builtIndex = await readFile(builtIndexPath, 'utf8')
			expect(builtIndex).toContain('import.meta.pluxel')
			expect(builtIndex).toContain('node:dns/promises')

			// 2. Native unbundled Node execution (`import.meta.pluxel` is undefined -> falls back to node + open)
			const nativeLoaded = (await import(pathToFileURL(builtIndexPath).href)) as {
				probePlatform: () => Promise<string>
			}
			expect(await nativeLoaded.probePlatform()).toBe('node-dns:OPEN_CATALOG_ONLY_DEAD_CODE')

			// Link built @acme/multi-env into worker-app
			await mkdir(resolve(workerRoot, 'node_modules/@acme'), { recursive: true })
			await symlink(pluginRoot, resolve(workerRoot, 'node_modules/@acme/multi-env'))

			// 3. Stage 2 (`vite build` for target: 'cloudflare'): OXC folds `import.meta.pluxel` and prunes BOTH
			// `node:dns/promises` AND `OPEN_CATALOG_ONLY_DEAD_CODE` out of the Worker bundle!
			const bundleResult = await viteBuild({
				root: workerRoot,
				configFile: false,
				logLevel: 'silent',
				resolve: {
					conditions: ['workerd', 'worker', 'module', 'production'],
				},
				plugins: [pluxelVite({ target: 'cloudflare' })],
				build: {
					write: false,
					minify: false,
					target: 'esnext',
					lib: { entry: resolve(workerRoot, 'entry.ts'), formats: ['es'] },
					rolldownOptions: { output: { codeSplitting: false } },
				},
			})
			const output = (Array.isArray(bundleResult) ? bundleResult[0]! : bundleResult) as {
				output: Array<{ type: string; code?: string }>
			}
			const chunk = output.output.find((c) => c.type === 'chunk')!
			expect(chunk.code).toContain('portable-web')
			expect(chunk.code).toContain('fixed-pruned')
			expect(chunk.code).not.toContain('node:dns')
			expect(chunk.code).not.toContain('node-dns')
			expect(chunk.code).not.toContain('OPEN_CATALOG_ONLY_DEAD_CODE')

			const outFile = join(workerRoot, 'built-worker.mjs')
			await writeFile(outFile, chunk.code!, 'utf8')
			const loaded = (await import(pathToFileURL(outFile).href)) as {
				runOnce: () => Promise<string>
			}
			expect(await loaded.runOnce()).toBe('portable-web:fixed-pruned:cloudflare:fixed')

			// 4. Stage 2 (`vite dev` for browser/embedded client): prunes `node:dns/promises` before `vite:import-analysis`
			// while preserving `catalog: 'open'` for dev HMR!
			const devServer = await createServer({
				root: pluginRoot,
				configFile: false,
				logLevel: 'silent',
				optimizeDeps: { noDiscovery: true },
				server: { middlewareMode: true, watch: null },
				plugins: [pluxelVite({ target: 'embedded' })],
			})
			try {
				const devTransformed = await devServer.environments.client.transformRequest('/src/index.ts')
				expect(devTransformed?.code).toContain('portable-web')
				expect(devTransformed?.code).toContain('OPEN_CATALOG_ONLY_DEAD_CODE')
				expect(devTransformed?.code).not.toContain('node:dns')
				expect(devTransformed?.map).toMatchObject({
					sourcesContent: [await readFile(resolve(pluginRoot, 'src/index.ts'), 'utf8')],
				})
			} finally {
				await devServer.close()
			}

			// 5. Negative check: unguarded static Node builtin without `pluxel.targets` is still rejected by `vp pack`
			await writeFile(
				resolve(pluginRoot, 'src/index.ts'),
				`import { readFileSync } from 'node:fs'\nimport { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class MultiEnvPlugin extends BasePlugin { check() { return typeof readFileSync } }\n`,
				'utf8',
			)
			await expect(
				packBuild({
					config: false,
					report: false,
					logLevel: 'silent',
					cwd: pluginRoot,
					entry: ['src/index.ts'],
					plugins: [pluginPackage({ root: pluginRoot, log: () => {} })],
				}),
			).rejects.toThrow(/pluxel\.targets|node:fs/)
		})

		it('isolates declarative top-level calls during Vite build and delivers AOT prebuild data to ctx.prebuild', async () => {
			const RulesPrebuild = definePrebuild<{ readonly compiled: readonly string[] }>({
				id: '@acme/rules/precompiled',
				parse(raw) {
					if (
						!raw ||
						typeof raw !== 'object' ||
						!Array.isArray((raw as { compiled?: unknown }).compiled)
					) {
						throw new TypeError('Invalid rules prebuild')
					}
					return Object.freeze({
						compiled: Object.freeze([...(raw as { compiled: string[] }).compiled]),
					})
				},
			})

			await using fixture = await createDiskFixture({
				'package.json': JSON.stringify({
					name: 'prebuild-worker-app',
					private: true,
					type: 'module',
				}),
				'node_modules/@acme/rules-sdk/package.json': JSON.stringify({
					name: '@acme/rules-sdk',
					version: '1.0.0',
					type: 'module',
					exports: { '.': './index.mjs' },
				}),
				'node_modules/@acme/rules-sdk/index.mjs': `
export function defineRules(list) {
	return Object.freeze(list.map((item) => String(item).trim()))
}
`,
				'rules-plugin.ts': `
import { BasePlugin, definePrebuild, Plugin } from '@pluxel/core'
import { defineRules } from '@acme/rules-sdk'

export const SharedKey = definePrebuild({
	id: '@acme/rules/precompiled',
	parse: (raw) => raw,
})

const localUnexportedRules = defineRules(['  alpha ', 'beta  '])

@Plugin()
export class RulesPlugin extends BasePlugin {
	read() {
		return {
			runtime: this.ctx.runtime,
			rawRules: localUnexportedRules,
			prebuilt: this.ctx.prebuild(SharedKey),
		}
	}
}
`,
				'entry.ts': `
import { defineRules } from '@acme/rules-sdk'
import { defineApplication } from '@pluxel/host/application'
import { createWorkerHost } from '@pluxel/host/cloudflare'
import { RulesPlugin } from './rules-plugin'

const entryRules = defineRules(['gamma'])

const worker = createWorkerHost(
	defineApplication(() => ({
		policy: { defaultAutoStart: true },
		plugins: [RulesPlugin],
	})),
)

export async function inspectWorker() {
	void entryRules
	const tasks: Promise<unknown>[] = []
	const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p) }
	const value = await worker.run({ ctx }, async (sdk) => {
		const { instance } = await sdk.plugin(RulesPlugin).instance()
		return instance.read()
	})
	await Promise.all(tasks)
	await worker.close()
	return value
}
`,
			})

			await linkPublishedWorkspacePackages(fixture.path, ['core', 'host'])

			const contributor: PluxelPrebuildContributor<{ readonly compiled: readonly string[] }> = {
				name: 'acme:rules-prebuild',
				key: RulesPrebuild,
				async build(ctx) {
					expect(ctx.runtime).toEqual({ target: 'cloudflare', catalog: 'fixed' })
					const sets = await ctx.evaluateDeclarations<readonly string[]>({
						sources: ['@acme/rules-sdk'],
						importedName: 'defineRules',
					})
					const merged = sets.flatMap((items) => items.map((item) => item.toUpperCase())).sort()
					return { compiled: merged }
				},
			}

			const bundleResult = await viteBuild({
				root: fixture.path,
				configFile: false,
				logLevel: 'silent',
				resolve: {
					conditions: ['workerd', 'worker', 'module', 'production'],
				},
				plugins: [
					pluxelVite({
						target: 'cloudflare',
						prebuild: [contributor],
					}),
				],
				build: {
					write: false,
					minify: true,
					target: 'esnext',
					lib: { entry: resolve(fixture.path, 'entry.ts'), formats: ['es'] },
					rolldownOptions: { output: { codeSplitting: false } },
				},
			})
			const output = (Array.isArray(bundleResult) ? bundleResult[0]! : bundleResult) as {
				output: Array<{ type: string; code?: string }>
			}
			const chunk = output.output.find((c) => c.type === 'chunk')!
			expect(chunk.code).toContain('ALPHA')
			expect(chunk.code).toContain('BETA')
			expect(chunk.code).toContain('GAMMA')
			expect(chunk.code).not.toContain('__PLUXEL_PREBUILD_')
			expect(chunk.code).not.toContain('globalThis.__PLUXEL')

			const builtPath = join(fixture.path, 'worker.mjs')
			await writeFile(builtPath, chunk.code!, 'utf8')
			const mod = (await import(pathToFileURL(builtPath).href)) as {
				inspectWorker: () => Promise<{
					runtime: { target: string; catalog: string }
					rawRules: readonly string[]
					prebuilt: { compiled: readonly string[] }
				}>
			}
			const result = await mod.inspectWorker()
			expect(result.runtime).toEqual({ target: 'cloudflare', catalog: 'fixed' })
			expect(result.prebuilt).toEqual({ compiled: ['ALPHA', 'BETA', 'GAMMA'] })
		})

		it('precompiles @pluxel/commands search across auto-discovered #i18n locales for a zero-tokenizer Cloudflare Worker', async () => {
			await using fixture = await createDiskFixture({
				'package.json': JSON.stringify({
					name: 'commands-prebuild-worker',
					private: true,
					type: 'module',
					imports: {
						'#i18n': './.pluxel/i18n/index.js',
						'#i18n/messages': './.pluxel/i18n/messages.js',
					},
				}),
				'project.inlang/settings.json': JSON.stringify({
					baseLocale: 'en',
					locales: ['en', 'zh-CN'],
					modules: [fileURLToPath(import.meta.resolve('@inlang/plugin-message-format'))],
					'plugin.inlang.messageFormat': {
						pathPattern: './messages/{locale}.json',
					},
				}),
				'messages/en.json': JSON.stringify({
					resolve_title: 'Resolve social post',
					resolve_desc: 'Extract post media and caption.',
				}),
				'messages/zh-CN.json': JSON.stringify({
					resolve_title: '小红书图文解析',
					resolve_desc: '解析小红书笔记正文与图片。',
				}),
				'media-plugin.ts': `
import { text } from '#i18n'
import { m } from '#i18n/messages'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const MediaRef = definePluginRef<MediaPlugin>()

export const mediaCommands = definePluginCommands(MediaRef, {
	resolve: defineCommandSpec({
		title: text(m.resolve_title),
		description: text(m.resolve_desc),
		input: Type.Object({ url: Type.String() }),
		output: Type.String(),
		annotations: { effect: 'read' },
	}),
})

@Plugin()
export class MediaPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(mediaCommands, {
			resolve: ({ url }) => Result.ok('resolved:' + url),
		})
	}
}
`,
				'entry.ts': `
import { Commands, commands } from '@pluxel/commands/pluxel'
import { defineApplication } from '@pluxel/host/application'
import { createWorkerHost } from '@pluxel/host/cloudflare'
import { MediaPlugin } from './media-plugin'

const worker = createWorkerHost(
	defineApplication(() => ({
		policy: { defaultAutoStart: true },
		plugins: [MediaPlugin],
		services: [commands()],
	})),
)

export async function queryWorker(query: string, locale?: string) {
	const tasks: Promise<unknown>[] = []
	const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p) }
	const names = await worker.run({ ctx }, async (sdk) => {
		const dir = sdk.ctx.service(Commands)
		return dir.search({ query, ...(locale ? { locale } : {}) }).items.map((item) => item.name)
	})
	await Promise.all(tasks)
	return names
}

export async function closeWorker() {
	await worker.close()
}
`,
			})

			await linkPublishedWorkspacePackages(fixture.path, ['core', 'host', 'commands'])
			const { commandsPrebuild } = await import('../../../commands/src/prebuild')

			const buildTimeTokenizerCalls: string[] = []
			const buildTimeJieba = (input: string): readonly string[] => {
				buildTimeTokenizerCalls.push(input)
				return input
					.replaceAll('小红书', ' 小红书 ')
					.replaceAll('图文解析', ' 图文 解析 ')
					.trim()
					.split(/\s+/)
					.filter(Boolean)
			}

			const bundleResult = await viteBuild({
				root: fixture.path,
				configFile: false,
				logLevel: 'silent',
				resolve: {
					conditions: ['workerd', 'worker', 'module', 'production'],
				},
				plugins: [
					pluxelVite({
						target: 'cloudflare',
						prebuild: [commandsPrebuild({ tokenizer: buildTimeJieba })],
					}),
				],
				build: {
					write: false,
					minify: true,
					target: 'esnext',
					lib: { entry: resolve(fixture.path, 'entry.ts'), formats: ['es'] },
					rolldownOptions: { output: { codeSplitting: false } },
				},
			})

			expect(buildTimeTokenizerCalls.some((item) => item.includes('小红书图文解析'))).toBe(true)

			const output = (Array.isArray(bundleResult) ? bundleResult[0]! : bundleResult) as {
				output: Array<{ type: string; code?: string }>
			}
			const chunk = output.output.find((c) => c.type === 'chunk')!
			expect(chunk.code).toContain('@pluxel/commands/search')
			expect(chunk.code).not.toContain('pluxel.i18n.textIdentity')

			const builtPath = join(fixture.path, 'commands-worker.mjs')
			await writeFile(builtPath, chunk.code!, 'utf8')
			const mod = (await import(pathToFileURL(builtPath).href)) as {
				queryWorker: (query: string, locale?: string) => Promise<string[]>
				closeWorker: () => Promise<void>
			}
			try {
				expect(await mod.queryWorker('social post')).toEqual(['resolve'])
				expect(await mod.queryWorker('小红书解析', 'zh-CN')).toEqual(['resolve'])
				await expect(mod.queryWorker('resolve', 'fr')).rejects.toThrow(
					/prebuilt search artifact on a fixed-catalog Host/,
				)
			} finally {
				await mod.closeWorker()
			}
		})

		it('infers environment target, traverses external plugin submodules, escapes HTML script tags, and prunes external target-guarded imports', async () => {
			const HtmlKey = definePrebuild<{
				readonly inferredTarget: string
				readonly snippet: string
				readonly commandTargets: readonly string[]
			}>({
				id: '@acme/test/html-and-ext',
				parse: (raw) => {
					if (!raw || typeof raw !== 'object') throw new TypeError('Invalid prebuild')
					return raw as {
						readonly inferredTarget: string
						readonly snippet: string
						readonly commandTargets: readonly string[]
					}
				},
			})

			await using fixture = await createDiskFixture({
				'package.json': JSON.stringify({
					name: 'ext-prebuild-app',
					private: true,
					type: 'module',
				}),
				'node_modules/@acme/node-only/package.json': JSON.stringify({
					name: '@acme/node-only',
					version: '1.0.0',
					type: 'module',
					exports: { '.': './index.mjs' },
					pluxel: { targets: ['node'] },
				}),
				'node_modules/@acme/node-only/index.mjs': 'export const nodeSecret = 42;\n',
				'plugins/ext-plugin/package.json': JSON.stringify({
					name: '@acme/ext-plugin',
					version: '1.0.0',
					type: 'module',
					exports: {
						'.': {
							'@pluxel/hmr': './src/index.ts',
							default: './src/index.ts',
						},
						'./package.json': './package.json',
					},
					pluxel: { artifactRoot: 'dist' },
				}),
				'plugins/ext-plugin/src/commands.ts': `
				import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
				import { definePluginRef } from '@pluxel/core'
				import { Type } from '@pluxel/commands/typebox'
				import type { ExtPlugin } from './index.ts'

				const ExtRef = definePluginRef<ExtPlugin>()
				const targetTag = import.meta.pluxel?.target ?? 'node'

				export const extCommands = definePluginCommands(ExtRef, {
					sanitize: defineCommandSpec({
						description: 'Sanitize <script>alert(1)</script> on ' + targetTag,
						input: Type.Object({}),
						output: Type.String(),
						annotations: { effect: 'read' },
					}),
				})
			`,
				'plugins/ext-plugin/src/index.ts': `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { extCommands } from './commands.ts'

				export async function loadOptionalNodeDriver() {
					if ((import.meta.pluxel?.target ?? 'node') === 'node') {
						return import('@acme/node-only')
					}
					return undefined
				}

				@Plugin({ displayName: 'Ext' })
				export class ExtPlugin extends BasePlugin {
					readonly defs = extCommands
				}
			`,
				'entry.ts': `
				import { defineApplication } from '@pluxel/host/application'
				import { ExtPlugin } from '@acme/ext-plugin'

				export const app = defineApplication(() => ({
					plugins: [ExtPlugin],
				}))
			`,
			})

			await linkPublishedWorkspacePackages(fixture.path, ['core', 'host', 'commands'])
			await mkdir(join(fixture.path, 'node_modules/@acme'), { recursive: true })
			await symlink(
				resolve(fixture.path, 'plugins/ext-plugin'),
				join(fixture.path, 'node_modules/@acme/ext-plugin'),
				'dir',
			)
			const { targetResolvePlugin } = await import('../../src/targets/resolve-plugin')

			let observedRuntime: { target: string; catalog: string } | undefined
			const contributor: PluxelPrebuildContributor<{
				readonly inferredTarget: string
				readonly snippet: string
				readonly commandTargets: readonly string[]
			}> = {
				name: 'test:html-and-ext',
				key: HtmlKey,
				async build(ctx) {
					observedRuntime = ctx.runtime
					const corpus = await ctx.evaluateDeclarations<{
						readonly entries: readonly {
							readonly locales: Record<string, { description: string }>
						}[]
					}>({
						sources: ['@pluxel/commands/pluxel'],
						importedName: 'definePluginCommands',
						transform: {
							module: '@pluxel/commands/pluxel',
							exportName: 'extractCommandSearchCorpus',
						},
					})
					return {
						inferredTarget: ctx.runtime.target,
						snippet: '<script>evil()</script>',
						commandTargets: (corpus?.entries ?? []).map((entry) => entry.locales.en!.description),
					}
				},
			}

			// Notice: omit explicit `target` on `pluxelVite` so `resolve.conditions` ('workerd') infers `cloudflare`,
			// AND externalize `@acme/ext-plugin` while running `targetResolvePlugin('cloudflare', ...)`!
			const bundleResult = await viteBuild({
				root: fixture.path,
				configFile: false,
				logLevel: 'silent',
				resolve: {
					conditions: ['workerd', 'worker', 'module', 'production'],
				},
				plugins: [
					targetResolvePlugin('cloudflare', (id) => id === '@acme/ext-plugin') as never,
					pluxelVite({
						prebuild: [contributor],
					}),
				],
				build: {
					write: false,
					minify: false,
					target: 'esnext',
					lib: { entry: resolve(fixture.path, 'entry.ts'), formats: ['es'] },
					rolldownOptions: {
						external: ['@acme/ext-plugin', /^@pluxel\//],
						output: { codeSplitting: false },
					},
				},
			})

			expect(observedRuntime).toEqual({ target: 'cloudflare', catalog: 'fixed' })
			const output = (Array.isArray(bundleResult) ? bundleResult[0]! : bundleResult) as {
				output: Array<{ type: string; code?: string }>
			}
			const chunk = output.output.find((c) => c.type === 'chunk')!
			// Literal `</script>` is never emitted unescaped into JS output
			expect(chunk.code).not.toContain('</script>')
			expect(chunk.code).toMatch(/(?:\\u003c\/script>|<\\\/script>)/)
			// Target-specific branch inside sliced `./src/commands.ts` evaluated as `cloudflare`!
			expect(chunk.code).toContain('on cloudflare')
		})

		it('supports two-stage vp pack prebuild fragments, factory-wrapped commands, fail-fast dynamic call rejection, and isolated multi-environment Vite builds', async () => {
			const { commandsPackagePrebuild, commandsPrebuild } =
				await import('../../../commands/src/prebuild')

			// 1. Two-stage: Package builds tokenizer-independent corpus JSON during `vp pack` (`pluginPackage({ prebuild })`),
			//    including commands constructed through a cross-module factory helper!
			await using fixture = await createDiskFixture({
				'pkg-orders/package.json': JSON.stringify(
					{
						name: '@acme/orders-pkg',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./commands': {
								'@pluxel/hmr': './src/commands.ts',
								default: './dist/commands.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						dependencies: {
							'@sinclair/typebox': '*',
						},
						peerDependencies: {
							'@pluxel/core': '*',
							'@pluxel/commands': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'pkg-orders/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2024',
						module: 'ESNext',
						moduleResolution: 'bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
					include: ['src'],
				}),
				'pkg-orders/src/factory.ts': `
import type { PluginRef } from '@pluxel/core'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

export function createDomainCommands(ref: PluginRef<any>, label: string) {
	return definePluginCommands(ref, {
		sync: defineCommandSpec({
			title: label,
			description: 'Synchronize domain ledger for ' + label,
			input: Type.Object({ ledgerId: Type.String() }),
			output: Type.String(),
			annotations: { effect: 'write' },
		}),
	})
}
`,
				'pkg-orders/src/commands.ts': `
import { definePluginRef } from '@pluxel/core'
import { createDomainCommands } from './factory.ts'
import type { OrdersPlugin } from './index.ts'

const OrdersRef = definePluginRef<OrdersPlugin>()
export const ordersCommands = createDomainCommands(OrdersRef, '小红书订单同步')
`,
				'pkg-orders/src/index.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
import { Commands, Result } from '@pluxel/commands/pluxel'
import { ordersCommands } from './commands.ts'

@Plugin()
export class OrdersPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(ordersCommands, {
			sync: ({ ledgerId }) => Result.ok('synced:' + ledgerId),
		})
	}
}
`,
				'app/package.json': JSON.stringify({
					name: 'two-stage-app',
					private: true,
					type: 'module',
				}),
				'app/local-plugin.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const LocalRef = definePluginRef<LocalPlugin>()
export const localCommands = definePluginCommands(LocalRef, {
	ping: defineCommandSpec({
		title: '热力图探活',
		description: 'Probe local service health on ' + (import.meta.pluxel?.target ?? 'node'),
		input: Type.Object({}),
		output: Type.String(),
		annotations: { effect: 'read' },
	}),
})

@Plugin()
export class LocalPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(localCommands, {
			ping: () => Result.ok('pong'),
		})
	}
}
`,
				'app/worker-entry.ts': `
import { Commands, commands } from '@pluxel/commands/pluxel'
import { defineApplication } from '@pluxel/host/application'
import { createWorkerHost } from '@pluxel/host/cloudflare'
import { OrdersPlugin } from '@acme/orders-pkg'
import { LocalPlugin } from './local-plugin'

const worker = createWorkerHost(
	defineApplication(() => ({
		policy: { defaultAutoStart: true },
		plugins: [OrdersPlugin, LocalPlugin],
		services: [commands()],
	})),
)

export async function searchWorker(query: string) {
	const tasks: Promise<unknown>[] = []
	const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p) }
	const names = await worker.run({ ctx }, async (sdk) => {
		return sdk.ctx.service(Commands).search({ query }).items.map((item) => item.name)
	})
	await Promise.all(tasks)
	return names
}

export async function closeWorker() {
	await worker.close()
}
`,
				'app/client-entry.ts': `
import { Commands, commands } from '@pluxel/commands/pluxel'
import { defineApplication } from '@pluxel/host/application'
import { startEmbeddedHost } from '@pluxel/host/embedded'
import { LocalPlugin } from './local-plugin'

export const clientApp = defineApplication(() => ({
	document: 'session' as const,
	policy: { defaultAutoStart: true },
	plugins: [LocalPlugin],
	services: [commands()],
}))

export async function searchClient(query: string) {
	await using host = await startEmbeddedHost(clientApp)
	return host.ctx.service(Commands).search({ query }).items.map((item) => item.name)
}
`,
				'bad-app/package.json': JSON.stringify({
					name: 'bad-dynamic-commands-app',
					private: true,
					type: 'module',
				}),
				'bad-app/bad-plugin.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const BadRef = definePluginRef<BadPlugin>()

@Plugin()
export class BadPlugin extends BasePlugin {
	protected override init() {
		const dynamic = definePluginCommands(BadRef, {
			boom: defineCommandSpec({
				description: 'Dynamically declared inside init()',
				input: Type.Object({}),
				output: Type.String(),
				annotations: { effect: 'read' },
			}),
		})
		this.ctx.service(Commands).register(dynamic, { boom: () => Result.ok('boom') })
	}
}
`,
				'bad-app/entry.ts': `
import { commands } from '@pluxel/commands/pluxel'
import { defineApplication } from '@pluxel/host/application'
import { BadPlugin } from './bad-plugin'

export const badApp = defineApplication(() => ({
	plugins: [BadPlugin],
	services: [commands()],
}))
`,
			})

			const pkgRoot = resolve(fixture.path, 'pkg-orders')
			const appRoot = resolve(fixture.path, 'app')
			const badAppRoot = resolve(fixture.path, 'bad-app')
			await linkPublishedWorkspacePackages(pkgRoot, ['core', 'commands'])
			await mkdir(resolve(pkgRoot, 'node_modules/@sinclair'), { recursive: true })
			await symlink(
				realpathSync(
					fileURLToPath(
						new URL('../../../commands/node_modules/@sinclair/typebox', import.meta.url),
					),
				),
				resolve(pkgRoot, 'node_modules/@sinclair/typebox'),
				'dir',
			)
			await linkPublishedWorkspacePackages(appRoot, ['core', 'host', 'commands'])
			await linkPublishedWorkspacePackages(badAppRoot, ['core', 'host', 'commands'])

			// Stage 1: Build @acme/orders-pkg with `pluginPackage({ prebuild: [commandsPackagePrebuild()] })`
			const packResult = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: pkgRoot,
				entry: { index: 'src/index.ts', commands: 'src/commands.ts' },
				plugins: [
					pluginPackage({
						root: pkgRoot,
						prebuild: [commandsPackagePrebuild()],
						log: () => {},
					}),
				],
			})
			await Promise.all(packResult.bundles.map((b) => b[Symbol.asyncDispose]()))

			// Verify verified `dist/prebuild/manifest.json` + sha256-indexed corpus fragment exist!
			const manifestPath = resolve(pkgRoot, 'dist/prebuild/manifest.json')
			const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
				version: number
				fragments: Record<string, { file: string; sha256: string }>
			}
			expect(manifest.version).toBe(1)
			const corpusEntry = manifest.fragments['@pluxel/commands/search-corpus']
			expect(corpusEntry).toBeDefined()
			const fragmentJson = JSON.parse(
				await readFile(resolve(pkgRoot, 'dist/prebuild', corpusEntry!.file), 'utf8'),
			) as { schemaVersion: number; entries: Array<{ lowerPath: string }> }
			expect(fragmentJson.schemaVersion).toBe(1)
			expect(fragmentJson.entries.map((e) => e.lowerPath)).toEqual(['sync'])

			// Link built @acme/orders-pkg into app
			await mkdir(resolve(appRoot, 'node_modules/@acme'), { recursive: true })
			await symlink(pkgRoot, resolve(appRoot, 'node_modules/@acme/orders-pkg'))

			// Stage 2: Multi-environment Vite build (`client` embedded + `cloudflare` worker in ONE builder!)
			const customAppTokenizer = (input: string) =>
				input
					.replaceAll('小红书', ' 小红书 ')
					.replaceAll('热力图', ' 热力图 ')
					.replaceAll('探活', ' 探活 ')
					.trim()
					.split(/\s+/)
					.filter(Boolean)

			const observedEnvs: Array<{
				target: string
				catalog: string
				prebuildPkgCount: number
			}> = []
			const EnvProbeKey = definePrebuild<{ readonly envTag: string }>({
				id: '@acme/test/env-probe',
				parse: (raw) => raw as { readonly envTag: string },
			})
			const envProbeContributor: PluxelPrebuildContributor<{ readonly envTag: string }> = {
				name: 'test:env-probe',
				key: EnvProbeKey,
				async build(ctx) {
					const { CommandSearchCorpusPrebuild } = await import('../../../commands/src/pluxel')
					const fragments = await ctx.readPackageFragments(CommandSearchCorpusPrebuild)
					observedEnvs.push({
						target: ctx.runtime.target,
						catalog: ctx.runtime.catalog,
						prebuildPkgCount: fragments.length,
					})
					return { envTag: `${ctx.runtime.target}:${ctx.runtime.catalog}:${fragments.length}` }
				},
			}

			const builder = await createBuilder({
				root: appRoot,
				configFile: false,
				logLevel: 'silent',
				plugins: [
					pluxelVite({
						environments: ['client', 'cloudflare'],
						prebuild: [commandsPrebuild({ tokenizer: customAppTokenizer }), envProbeContributor],
					}),
				],
				environments: {
					client: {
						consumer: 'client',
						build: {
							outDir: 'dist/client',
							minify: true,
							target: 'esnext',
							lib: {
								entry: resolve(appRoot, 'client-entry.ts'),
								formats: ['es'],
							},
							rolldownOptions: {
								output: { codeSplitting: false, entryFileNames: 'client-entry.mjs' },
							},
						},
					},
					cloudflare: {
						consumer: 'server',
						resolve: {
							conditions: ['workerd', 'worker', 'module', 'production'],
						},
						build: {
							outDir: 'dist/worker',
							minify: true,
							target: 'esnext',
							lib: {
								entry: resolve(appRoot, 'worker-entry.ts'),
								formats: ['es'],
							},
							rolldownOptions: {
								output: { codeSplitting: false, entryFileNames: 'worker-entry.mjs' },
							},
						},
					},
				},
			})
			await builder.buildApp()

			// Both environments built cleanly with distinct isolated runtimes & package fragment sets!
			expect(observedEnvs).toEqual(
				expect.arrayContaining([
					{ target: 'embedded', catalog: 'fixed', prebuildPkgCount: 0 },
					{ target: 'cloudflare', catalog: 'fixed', prebuildPkgCount: 1 },
				]),
			)

			const workerCode = await readFile(resolve(appRoot, 'dist/worker/worker-entry.mjs'), 'utf8')
			const clientCode = await readFile(resolve(appRoot, 'dist/client/client-entry.mjs'), 'utf8')
			expect(workerCode).toContain('cloudflare:fixed:1')
			expect(workerCode).not.toContain('embedded:fixed:0')
			expect(clientCode).toContain('embedded:fixed:0')
			expect(clientCode).not.toContain('cloudflare:fixed:1')

			// Execute built worker & verify BOTH packaged factory-built commands AND local commands work!
			const workerMod = (await import(
				pathToFileURL(resolve(appRoot, 'dist/worker/worker-entry.mjs')).href
			)) as {
				searchWorker: (q: string) => Promise<string[]>
				closeWorker: () => Promise<void>
			}
			try {
				expect(await workerMod.searchWorker('小红书 订单')).toEqual(['sync'])
				expect(await workerMod.searchWorker('热力图 探活')).toEqual(['ping'])
				expect(await workerMod.searchWorker('cloudflare')).toEqual(['ping'])
			} finally {
				await workerMod.closeWorker()
			}

			// Execute built client & verify embedded target folded cleanly
			const clientMod = (await import(
				pathToFileURL(resolve(appRoot, 'dist/client/client-entry.mjs')).href
			)) as {
				searchClient: (q: string) => Promise<string[]>
			}
			expect(await clientMod.searchClient('embedded')).toEqual(['ping'])

			// 3. Integrity verification: tampering with a package fragment fails the downstream build loudly!
			const fragmentFilePath = resolve(pkgRoot, 'dist/prebuild', corpusEntry!.file)
			const originalFragment = await readFile(fragmentFilePath, 'utf8')
			await writeFile(fragmentFilePath, `${originalFragment} `, 'utf8')
			try {
				await expect(
					viteBuild({
						root: appRoot,
						configFile: false,
						logLevel: 'silent',
						resolve: { conditions: ['workerd', 'worker', 'module', 'production'] },
						plugins: [
							pluxelVite({
								target: 'cloudflare',
								prebuild: [commandsPrebuild()],
							}),
						],
						build: {
							write: false,
							lib: { entry: resolve(appRoot, 'worker-entry.ts'), formats: ['es'] },
						},
					}),
				).rejects.toThrow(/Integrity check failed/)
			} finally {
				await writeFile(fragmentFilePath, originalFragment, 'utf8')
			}

			// 4. Fail-fast diagnostic: calling definePluginCommands() inside Plugin.init() errors loudly!
			await expect(
				viteBuild({
					root: badAppRoot,
					configFile: false,
					logLevel: 'silent',
					resolve: { conditions: ['workerd', 'worker', 'module', 'production'] },
					plugins: [
						pluxelVite({
							target: 'cloudflare',
							prebuild: [commandsPrebuild()],
						}),
					],
					build: {
						write: false,
						lib: { entry: resolve(badAppRoot, 'entry.ts'), formats: ['es'] },
					},
				}),
			).rejects.toThrow(/Non-extractable definePluginCommands\(\) call/)
		})

		it('delivers prebuild artifacts and deterministic chunk hashing across pluxelApplication standalone and modules builds', async () => {
			const { commandsPackagePrebuild, commandsPrebuild } =
				await import('../../../commands/src/prebuild')
			const VersionKey = definePrebuild<{ readonly rev: number }>({
				id: '@acme/app/revision',
				parse: (raw) => raw as { readonly rev: number },
			})

			await using fixture = await createDiskFixture({
				'ext-pkg/package.json': JSON.stringify(
					{
						name: '@acme/ledger-pkg',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						peerDependencies: {
							'@pluxel/core': '*',
							'@pluxel/commands': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'ext-pkg/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2024',
						module: 'ESNext',
						moduleResolution: 'bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
					include: ['src'],
				}),
				'ext-pkg/src/index.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const LedgerRef = definePluginRef<LedgerPlugin>()
const ledgerCommands = definePluginCommands(LedgerRef, {
	audit: defineCommandSpec({
		title: 'Audit ledger entries',
		description: 'Inspect immutable ledger checkpoints.',
		input: Type.Object({}),
		output: Type.String(),
		annotations: { effect: 'read' },
	}),
})

@Plugin()
export class LedgerPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(ledgerCommands, {
			audit: () => Result.ok('ok'),
		})
	}
}
`,
				'app/package.json': JSON.stringify({
					name: 'node-prebuild-app',
					version: '1.0.0',
					private: true,
					type: 'module',
					dependencies: {
						'@acme/ledger-pkg': '1.0.0',
					},
				}),
				'app/app.ts': `
import { commands } from '@pluxel/commands/pluxel'
import { defineHostApplication } from '@pluxel/host'
import { LedgerPlugin } from '@acme/ledger-pkg'

export default defineHostApplication(() => ({
	document: 'session',
	policy: { defaultAutoStart: true },
	plugins: [LedgerPlugin],
	services: [commands()],
}))
`,
			})

			const extRoot = resolve(fixture.path, 'ext-pkg')
			const appRoot = resolve(fixture.path, 'app')
			await linkPublishedWorkspacePackages(extRoot, ['core', 'commands'])
			await linkPublishedWorkspacePackages(appRoot, ['core', 'host', 'commands'])

			// Stage 1: package emits `dist/prebuild/manifest.json`
			const pkgPack = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: extRoot,
				entry: { index: 'src/index.ts' },
				plugins: [
					pluginPackage({
						root: extRoot,
						prebuild: [commandsPackagePrebuild()],
						log: () => {},
					}),
				],
			})
			await Promise.all(pkgPack.bundles.map((b) => b[Symbol.asyncDispose]()))

			await mkdir(resolve(appRoot, 'node_modules/@acme'), { recursive: true })
			await symlink(extRoot, resolve(appRoot, 'node_modules/@acme/ledger-pkg'), 'dir')

			const runStandalone = async (rev: number, outDir: string) => {
				const revisionContributor: PluxelPrebuildContributor<{ readonly rev: number }> = {
					name: 'test:revision',
					key: VersionKey,
					build(ctx) {
						expect(ctx.runtime).toEqual({ target: 'node', catalog: 'fixed' })
						return { rev }
					},
				}
				const built = await packBuild({
					config: false,
					report: false,
					logLevel: 'silent',
					cwd: appRoot,
					entry: './app.ts',
					outDir,
					outputOptions: { entryFileNames: '[name]-[hash].mjs' },
					plugins: [
						pluxelApplication({
							delivery: 'standalone',
							variant: 'headless',
							prebuild: [commandsPrebuild(), revisionContributor],
						}),
					],
				})
				await Promise.all(built.bundles.map((b) => b[Symbol.asyncDispose]()))
				const deployment = JSON.parse(
					await readFile(resolve(appRoot, outDir, 'pluxel-deployment.json'), 'utf8'),
				) as { application: { catalogHash: string }; server: { entry: string } }
				return deployment
			}

			// Standalone: deterministic entry filename hash & catalogHash match on identical input
			// and invalidate cleanly via augmentChunkHash when prebuild output changes!
			const deployRev1A = await runStandalone(1, 'dist-standalone-1a')
			const deployRev1B = await runStandalone(1, 'dist-standalone-1b')
			const deployRev2 = await runStandalone(2, 'dist-standalone-2')
			expect(deployRev1A.server.entry).toBe(deployRev1B.server.entry)
			expect(deployRev1A.application.catalogHash).toBe(deployRev1B.application.catalogHash)
			expect(deployRev2.server.entry).not.toBe(deployRev1A.server.entry)
			expect(deployRev2.application.catalogHash).not.toBe(deployRev1A.application.catalogHash)

			const standaloneCode = await readFile(
				resolve(appRoot, 'dist-standalone-1a', deployRev1A.server.entry),
				'utf8',
			)
			expect(standaloneCode).toContain('@pluxel/commands/search')
			expect(standaloneCode).toContain('@acme/app/revision')
			expect(standaloneCode).not.toContain('__PLUXEL_PREBUILD_SLOT_')
			expect(standaloneCode).not.toContain('globalThis.__PLUXEL')

			// Modules delivery: reads external `@acme/ledger-pkg` prebuild fragment without bundling it
			let observedModulesRuntime: { target: string; catalog: string } | undefined
			let observedExternalPrebuildPkgs = 0
			const modulesBuilt = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: appRoot,
				entry: './app.ts',
				outDir: 'dist-modules',
				plugins: [
					pluxelApplication({
						delivery: 'modules',
						variant: 'headless',
						prebuild: [
							commandsPrebuild(),
							{
								name: 'test:modules-probe',
								key: VersionKey,
								async build(ctx) {
									observedModulesRuntime = ctx.runtime
									const { CommandSearchCorpusPrebuild } =
										await import('../../../commands/src/pluxel')
									const frags = await ctx.readPackageFragments(CommandSearchCorpusPrebuild)
									observedExternalPrebuildPkgs = frags.filter(
										(f) => f.package.source === 'external',
									).length
									return { rev: 99 }
								},
							},
						],
					}),
				],
			})
			await Promise.all(modulesBuilt.bundles.map((b) => b[Symbol.asyncDispose]()))

			expect(observedModulesRuntime).toEqual({ target: 'node', catalog: 'open' })
			expect(observedExternalPrebuildPkgs).toBe(1)
			const modulesEntryCode = await readFile(resolve(appRoot, 'dist-modules/app.mjs'), 'utf8')
			expect(modulesEntryCode).toContain('@pluxel/commands/search')
			expect(modulesEntryCode).not.toContain('__PLUXEL_PREBUILD_SLOT_')
		})

		it('ignores stale dist/prebuild fragments when live src/ is bundled, propagates export * factories, fails closed on runtime-dependent package prebuild, resolves transitive externals, and enforces Worker timeout', async () => {
			const { commandsPackagePrebuild, commandsPrebuild } =
				await import('../../../commands/src/prebuild')

			await using fixture = await createDiskFixture({
				// Package with a stale dist/prebuild/manifest.json AND fresh src/ using `export *` barrel
				'live-pkg/package.json': JSON.stringify(
					{
						name: '@acme/live-pkg',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						peerDependencies: {
							'@pluxel/core': '*',
							'@pluxel/commands': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'live-pkg/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2022',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
				}),
				'live-pkg/src/raw-factory.ts': `
import type { PluginRef } from '@pluxel/core'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

export function makeBarrelCommand(plugin: PluginRef<any>, description: string) {
	return definePluginCommands(plugin, {
		sync: defineCommandSpec({
			title: 'Fresh Source Command',
			description,
			input: Type.Object({ id: Type.String() }),
			output: Type.Boolean(),
			annotations: { effect: 'read' },
		}),
	})
}
`,
				'live-pkg/src/factory-barrel.ts': `export * from './raw-factory.ts'\n`,
				'live-pkg/src/index.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, Result } from '@pluxel/commands/pluxel'
import { makeBarrelCommand } from './factory-barrel.ts'

const LiveRef = definePluginRef<LiveSourcePlugin>()

@Plugin()
export class LiveSourcePlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(liveCmds, {
			sync: () => Result.ok(true),
		})
	}
}

const liveCmds = makeBarrelCommand(LiveRef, 'Original packaged description.')
`,
				// Package whose command declaration directly depends on import.meta.pluxel
				'target-dep-pkg/package.json': JSON.stringify(
					{
						name: '@acme/target-dep-pkg',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						peerDependencies: {
							'@pluxel/core': '*',
							'@pluxel/commands': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'target-dep-pkg/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2022',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
				}),
				'target-dep-pkg/src/index.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const TargetDepRef = definePluginRef<TargetDepPlugin>()

@Plugin()
export class TargetDepPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(targetDepCmds, {
			ping: () => Result.ok(true),
		})
	}
}

const targetDepCmds = definePluginCommands(TargetDepRef, {
	ping: defineCommandSpec({
		description:
			(import.meta.pluxel?.target ?? 'node') === 'cloudflare'
				? 'Edge ping'
				: 'Node ping',
		input: Type.Object({}),
		output: Type.Boolean(),
		annotations: { effect: 'read' },
	}),
})
`,
				// Transitive external package imported ONLY by a nested bundled package (not a direct dep of app)
				'transitive-ext/package.json': JSON.stringify(
					{
						name: '@acme/transitive-ext',
						version: '1.0.0',
						type: 'module',
						exports: {
							'.': {
								'@pluxel/hmr': './src/index.ts',
								default: './dist/index.mjs',
							},
							'./control': {
								types: './dist/control/index.d.mts',
								import: './dist/control/index.mjs',
								default: './dist/control/index.mjs',
							},
							'./package.json': './package.json',
						},
						peerDependencies: {
							'@pluxel/core': '*',
							'@pluxel/commands': '*',
						},
						pluxel: {
							artifactRoot: 'dist',
							control: './dist/control/manifest.json',
						},
					},
					null,
					2,
				),
				'transitive-ext/tsconfig.json': JSON.stringify({
					compilerOptions: {
						target: 'ES2022',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						experimentalDecorators: true,
						strict: true,
						skipLibCheck: true,
					},
				}),
				'transitive-ext/src/index.ts': `
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const TransitiveRef = definePluginRef<TransitiveExtPlugin>()

@Plugin()
export class TransitiveExtPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(transCmds, {
			audit: () => Result.ok(true),
		})
	}
}

const transCmds = definePluginCommands(TransitiveRef, {
	audit: defineCommandSpec({
		title: 'Transitive Audit',
		description: 'Inspect transitive audit ledger.',
		input: Type.Object({}),
		output: Type.Boolean(),
		annotations: { effect: 'read' },
	}),
})
`,
				// Nested bundled wrapper package that imports `@acme/transitive-ext` via its OWN node_modules
				'middle-pkg/package.json': JSON.stringify(
					{
						name: '@acme/middle-pkg',
						version: '1.0.0',
						type: 'module',
						exports: { '.': './src/index.ts' },
					},
					null,
					2,
				),
				'middle-pkg/src/index.ts': `
export { TransitiveExtPlugin } from '@acme/transitive-ext'
`,
				'app/package.json': JSON.stringify({
					name: '@acme/regression-app',
					type: 'module',
				}),
				'app/entry.ts': `
import { defineApplication, startWorkerHost } from '@pluxel/host/cloudflare'
import { commands, Commands } from '@pluxel/commands/pluxel'
import { LiveSourcePlugin } from '@acme/live-pkg'
import { TransitiveExtPlugin } from '@acme/middle-pkg'

const app = defineApplication(() => ({
	services: [commands()],
	plugins: [LiveSourcePlugin, TransitiveExtPlugin],
}))

export async function runLiveSearch(query: string) {
	await using worker = startWorkerHost(app)
	return worker.run(({ ctx }) => ctx.service(Commands).search({ query, locale: 'en' }))
}
`,
			})

			const livePkgRoot = resolve(fixture.path, 'live-pkg')
			const targetDepRoot = resolve(fixture.path, 'target-dep-pkg')
			const transitiveRoot = resolve(fixture.path, 'transitive-ext')
			const middleRoot = resolve(fixture.path, 'middle-pkg')
			const appRoot = resolve(fixture.path, 'app')

			const typeboxPath = realpathSync(
				fileURLToPath(new URL('../../../commands/node_modules/@sinclair/typebox', import.meta.url)),
			)
			for (const dir of [livePkgRoot, targetDepRoot, transitiveRoot, appRoot]) {
				await linkPublishedWorkspacePackages(dir, ['core', 'host', 'commands'])
				await mkdir(resolve(dir, 'node_modules/@sinclair'), { recursive: true })
				await symlink(typeboxPath, resolve(dir, 'node_modules/@sinclair/typebox'), 'dir')
			}

			// 1. Package-stage prebuild succeeds with `export *` barrel factory propagation
			const livePack = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: livePkgRoot,
				entry: { index: 'src/index.ts' },
				outDir: 'dist',
				plugins: [pluginPackage({ root: livePkgRoot, prebuild: [commandsPackagePrebuild()] })],
			})
			await Promise.all(livePack.bundles.map((b) => b[Symbol.asyncDispose]()))
			const liveManifest = JSON.parse(
				await readFile(resolve(livePkgRoot, 'dist/prebuild/manifest.json'), 'utf8'),
			) as { version: number; fragments: Record<string, { file: string; sha256: string }> }
			expect(liveManifest.version).toBe(1)
			expect(liveManifest.fragments['@pluxel/commands/search-corpus']).toBeDefined()

			// 2. Package-stage prebuild fails closed on declarations referencing `import.meta.pluxel`
			await expect(
				packBuild({
					config: false,
					report: false,
					logLevel: 'silent',
					cwd: targetDepRoot,
					entry: { index: 'src/index.ts' },
					outDir: 'dist',
					plugins: [pluginPackage({ root: targetDepRoot, prebuild: [commandsPackagePrebuild()] })],
				}),
			).rejects.toThrow(/Runtime-dependent definePluginCommands\(\) declaration/)

			// 3. Build `@acme/transitive-ext` with package prebuild and link it ONLY under middle-pkg/node_modules
			// (simulating pnpm strict isolation where app/node_modules does NOT contain `@acme/transitive-ext`)
			const transPack = await packBuild({
				config: false,
				report: false,
				logLevel: 'silent',
				cwd: transitiveRoot,
				entry: { index: 'src/index.ts' },
				outDir: 'dist',
				plugins: [pluginPackage({ root: transitiveRoot, prebuild: [commandsPackagePrebuild()] })],
			})
			await Promise.all(transPack.bundles.map((b) => b[Symbol.asyncDispose]()))

			await mkdir(resolve(middleRoot, 'node_modules/@acme'), { recursive: true })
			await symlink(transitiveRoot, resolve(middleRoot, 'node_modules/@acme/transitive-ext'), 'dir')
			await mkdir(resolve(appRoot, 'node_modules/@acme'), { recursive: true })
			await symlink(livePkgRoot, resolve(appRoot, 'node_modules/@acme/live-pkg'), 'dir')
			await symlink(middleRoot, resolve(appRoot, 'node_modules/@acme/middle-pkg'), 'dir')

			// 4. Edit live-pkg/src/index.ts WITHOUT rebuilding dist/ -> dist/prebuild/manifest.json is now STALE!
			await writeFile(
				resolve(livePkgRoot, 'src/index.ts'),
				`
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, Result } from '@pluxel/commands/pluxel'
import { makeBarrelCommand } from './factory-barrel.ts'

const LiveRef = definePluginRef<LiveSourcePlugin>()

@Plugin()
export class LiveSourcePlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Commands).register(liveCmds, {
			sync: () => Result.ok(true),
		})
	}
}

const liveCmds = makeBarrelCommand(LiveRef, 'Refreshed quantum telemetry synchronization.')
`,
			)

			// App bundles `@acme/live-pkg` via `@pluxel/hmr` (live src/) and keeps `@acme/transitive-ext` external
			await viteBuild({
				configFile: false,
				logLevel: 'silent',
				root: appRoot,
				resolve: {
					conditions: ['@pluxel/hmr', 'import', 'module', 'default'],
				},
				environments: {
					ssr: {
						resolve: {
							conditions: ['@pluxel/hmr', 'import', 'module', 'default'],
						},
					},
				},
				plugins: [
					pluxelVite({
						target: 'cloudflare',
						prebuild: [commandsPrebuild()],
					}),
				],
				build: {
					ssr: resolve(appRoot, 'entry.ts'),
					outDir: resolve(appRoot, 'dist-app'),
					emptyOutDir: true,
					minify: false,
					rolldownOptions: {
						external: ['@acme/transitive-ext'],
						output: { format: 'esm', entryFileNames: 'entry.mjs' },
					},
				},
			})

			const builtAppCode = await readFile(resolve(appRoot, 'dist-app/entry.mjs'), 'utf8')
			const payloadMatch = builtAppCode.match(/"@pluxel\/commands\/search"\s*:\s*("([^"\\]|\\.)*")/)
			expect(payloadMatch).not.toBeNull()
			const compiledSearch = JSON.parse(JSON.parse(payloadMatch![1]!) as string) as {
				terms: string[]
			}
			// Fresh src/ wording MUST be compiled into @pluxel/commands/search (NOT stale dist/prebuild/manifest.json!)
			expect(compiledSearch.terms).toContain('quantum')
			expect(compiledSearch.terms).toContain('telemetry')
			expect(compiledSearch.terms).not.toContain('packaged')
			// Transitive external package fragment MUST also be discovered through middle-pkg's directory!
			expect(compiledSearch.terms).toContain('audit')
			expect(compiledSearch.terms).toContain('ledger')

			// 5. Worker evaluator enforces bounded timeout instead of hanging indefinitely
			await expect(
				evaluateDeclarations(
					appRoot,
					[
						{
							id: resolve(appRoot, 'hang.ts'),
							code: `
import { defineHang } from '@acme/hang-helper'
export const x = defineHang((() => { while (true) {} })())
`,
						},
					],
					{
						sources: ['@acme/hang-helper'],
						importedName: 'defineHang',
					},
					{
						timeoutMs: 150,
						allModulesById: new Map([
							['@acme/hang-helper', 'export const defineHang = () => ({ ok: true })'],
						]),
					},
				),
			).rejects.toThrow(/timed out after 150ms/)
		})
	},
)
