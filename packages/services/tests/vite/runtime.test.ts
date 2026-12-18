import { execFile } from 'node:child_process'
import { mkdir, symlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PLUGIN_LOWERING_ABI_VERSION } from '@pluxel/core/toolchain'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { describe, expect, it } from 'vitest'
import { staticPluginSource } from './static-plugin-source.mts'

const execFileAsync = promisify(execFile)
const workspaceRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const runner = fileURLToPath(new URL('./runtime-runner.mts', import.meta.url))

describe('static Vite runtime', () => {
	it('consumes package-root lowering through Host and service composition', async () => {
		await using fixture = await createDiskFixture(
			{ 'pnpm-workspace.yaml': 'packages: []\n' },
			{ tempDir: resolve(workspaceRoot, 'packages/services/tests') },
		)
		const entryPath = fixture.getPath('pluxel.static.ts')
		const pluginPath = fixture.getPath('packages/vite-static/src/index.ts')
		const pluginRoot = fixture.getPath('packages/vite-static')
		const pluginLink = fixture.getPath('node_modules/@fixture/vite-static')
		const builtPluginRoot = fixture.getPath('packages/vite-built')
		const builtPluginLink = fixture.getPath('node_modules/@fixture/vite-built')
		await mkdir(fixture.getPath('packages/vite-static/src'), { recursive: true })
		await mkdir(fixture.getPath('fs'), { recursive: true })
		await mkdir(fixture.getPath('packages/vite-built/dist'), { recursive: true })
		await fixture.writeFile(
			'packages/vite-static/package.json',
			JSON.stringify({
				name: '@fixture/vite-static',
				type: 'module',
				exports: {
					'.': {
						'@pluxel/hmr': './src/index.ts',
						default: './dist/index.mjs',
					},
				},
			}),
		)
		await fixture.writeFile('packages/vite-static/src/index.ts', staticPluginSource('v1'))
		await fixture.writeFile(
			'packages/vite-built/package.json',
			JSON.stringify({
				name: '@fixture/vite-built',
				type: 'module',
				exports: { '.': './dist/index.mjs' },
			}),
		)
		await fixture.writeFile('packages/vite-built/dist/index.mjs', builtPluginSource())
		await mkdir(fixture.getPath('node_modules/@fixture'), { recursive: true })
		await symlink(pluginRoot, pluginLink, 'dir')
		await symlink(builtPluginRoot, builtPluginLink, 'dir')
		// The fixture Plugin is a separate package, so Services is a dependency rather than a self-reference.
		await mkdir(fixture.getPath('node_modules/@pluxel'), { recursive: true })
		await symlink(
			resolve(workspaceRoot, 'packages/services'),
			fixture.getPath('node_modules/@pluxel/services'),
			'dir',
		)
		await fixture.writeFile(
			'pluxel.static.ts',
			[
				"import { defineHostApplication, fromEnv, plugin } from '@pluxel/host'",
				"import { elysia } from '@pluxel/services/elysia'; import { commands } from '@pluxel/commands/pluxel'; import { nodeModules } from '@pluxel/services/node'; import { workers } from '@pluxel/services/workers';",
				"import { Passthrough } from '@pluxel/core/fs'",
				"import * as nativeFs from 'node:fs'",
				"import { ConfiguredPlugin, ConfiguredPluginConfig, PartOwner, PartProvider, runtimePlugins, ViteStatic } from '@fixture/vite-static'",
				'export default defineHostApplication(() => {',
				'    return {',
				"  name: 'static-vite-smoke',",
				'  plugins: [',
				"    plugin(ConfiguredPlugin, { autoStart: true, config: { label: fromEnv('VITE_STATIC_LABEL', { optional: true }) } }),",
				'    ...runtimePlugins.filter((target) => target !== ConfiguredPlugin).flatMap((target) =>',
				"      target === ViteStatic ? [plugin(ViteStatic, { autoStart: true }), plugin(ViteStatic.fork('east'), { autoStart: true }), plugin(ViteStatic.fork('west'), { autoStart: true })]",
				'        : [plugin(target, { autoStart: target === PartProvider || target === PartOwner ? true : undefined })]),',
				'  ],',

				'      services: [elysia(), commands(), nodeModules(), workers()],',
				`      coreConfig: { zenfs: { mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix: ${JSON.stringify(fixture.getPath('fs'))} } }, durableMounts: ['/'] } },`,
				'  prepare({ host, startup }) {',
				'    const capture = startup.bindings.capture',
				"    if (typeof capture === 'function') capture(host, runtimePlugins[0])",
				'  },',
				'  }',
				'})',
				'',
			].join('\n'),
		)

		await expect(
			execFileAsync(process.execPath, ['--import', 'tsx', runner], {
				cwd: resolve(workspaceRoot, 'packages/services'),
				env: {
					...process.env,
					CI: '1',
					PLUXEL_VITE_SMOKE_ROOT: fixture.path,
					PLUXEL_VITE_SMOKE_ENTRY: entryPath,
					PLUXEL_VITE_SMOKE_PLUGIN: pluginPath,
					PLUXEL_VITE_SMOKE_BUILT_PLUGIN: fixture.getPath('packages/vite-built/dist/index.mjs'),
					PLUXEL_VITE_SMOKE_CACHE: fixture.getPath('.vite-cache'),
					VITE_STATIC_LABEL: 'configured-through-vite',
				},
				timeout: 60_000,
			}),
		).resolves.toBeDefined()
	}, 90_000)
})

function builtPluginSource(): string {
	return [
		'// [pluxel-plugin-semantics] Injected facts',
		"import { BasePlugin, Plugin } from '@pluxel/core'",
		"import { __setPluginDefinition } from '@pluxel/core/toolchain'",
		'class BuiltStatic extends BasePlugin {}',
		"Plugin({ displayName: 'Built static' })(BuiltStatic)",
		'__setPluginDefinition(BuiltStatic, {',
		`  abiVersion: ${PLUGIN_LOWERING_ABI_VERSION},`,
		"  kind: 'plugin',",
		"  definition: { entry: { kind: 'package-root', packageName: '@fixture/vite-built' }, exportName: 'BuiltStatic' },",
		'})',
		'export { BuiltStatic }',
		'',
	].join('\n')
}
