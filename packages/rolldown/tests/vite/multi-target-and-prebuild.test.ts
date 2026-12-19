import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { definePrebuild } from '@pluxel/core'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { build as viteBuild, createServer } from 'vite'
import { build as packBuild } from 'vite-plus/pack'
import { describe, expect, it } from 'vitest'
import { pluginPackage } from '../../src/index'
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
					expect(ctx.target).toBe('cloudflare')
					const sets = await ctx.evaluateTopLevelCalls<readonly string[]>({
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

			let observedTarget: string | undefined
			const contributor: PluxelPrebuildContributor<{
				readonly inferredTarget: string
				readonly snippet: string
				readonly commandTargets: readonly string[]
			}> = {
				name: 'test:html-and-ext',
				key: HtmlKey,
				async build(ctx) {
					observedTarget = ctx.target
					const defs = await ctx.evaluateTopLevelCalls<{
						sanitize: unknown
					}>({
						sources: ['@pluxel/commands/pluxel'],
						importedName: 'definePluginCommands',
					})
					const { describeCommand } = await ctx.importModule<{
						describeCommand: (def: unknown) => { description: string }
					}>('@pluxel/commands/pluxel')
					return {
						inferredTarget: ctx.target ?? 'missing',
						snippet: '<script>evil()</script>',
						commandTargets: defs.map((d) => describeCommand(d.sanitize).description),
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

			expect(observedTarget).toBe('cloudflare')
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
	},
)
