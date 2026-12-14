import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'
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

describe('pluxel plugin DTS cache key & bypass rules', () => {
	it('distinguishes author built declaration exports from control-only and source-only exports', () => {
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
					'.': {
						types: './src/index.ts',
						'@pluxel/hmr': './src/index.ts',
						default: './dist/index.mjs',
					},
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
		expect(
			hasAuthorTypeExports({
				exports: {
					'.': {
						types: './src/index.ts',
						'@pluxel/hmr': './src/index.ts',
						default: './dist/index.mjs',
					},
				},
				publishConfig: {
					exports: {
						'.': { types: './dist/index.d.mts', default: './dist/index.mjs' },
					},
				},
			}),
		).toBe(true)
	})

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

	it('invalidates the cache key on tsconfig edits and workspace dependency declaration updates', async () => {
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
		const afterDep = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: resolvedStub,
		})
		expect(afterDep).toBeDefined()
		expect(afterDep!.key).not.toBe(before!.key)

		await writeFile(
			resolve(pluginRoot, 'tsconfig.build.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ES2023',
					module: 'ESNext',
					moduleResolution: 'bundler',
					strict: true,
					stripInternal: true,
					noEmit: true,
					skipLibCheck: true,
				},
				include: ['src'],
			}),
			'utf8',
		)
		const afterTsconfig = await preparePluginDtsCache({
			root: pluginRoot,
			packageJsonPath: resolve(pluginRoot, 'package.json'),
			resolved: resolvedStub,
		})
		expect(afterTsconfig).toBeDefined()
		expect(afterTsconfig!.key).not.toBe(afterDep!.key)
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
})
