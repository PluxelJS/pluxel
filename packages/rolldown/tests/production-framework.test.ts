import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { build as pack } from 'vite-plus/pack'
import { expect, it } from 'vitest'
import { pluxelApplication } from '../src/index'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace'

const { version: coreVersion } = JSON.parse(
	await readFile(new URL('../../core/package.json', import.meta.url), 'utf8'),
) as { version: string }
const { version: commandsVersion } = JSON.parse(
	await readFile(new URL('../../commands/package.json', import.meta.url), 'utf8'),
) as { version: string }

async function runPack(options: Parameters<typeof pack>[0]): Promise<void> {
	const { bundles } = await pack({
		report: false,
		logLevel: 'silent',
		...options,
		config: false,
	})
	await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
}

it('relocates an explicit native residual and its runtime-only data under the Pluxel namespace', async () => {
	const temporary = await mkdtemp(join(tmpdir(), 'pluxel-standalone-native-library-'))
	const root = join(temporary, 'source')
	const library = join(root, 'library')
	const deployed = join(temporary, 'delivery')
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host'])
		await mkdir(join(library, 'dist'), { recursive: true })
		await symlink(library, join(root, 'node_modules/@pluxel/native-fixture'), 'dir')
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'native-library-app', type: 'module' }),
		)
		await writeFile(
			join(library, 'package.json'),
			JSON.stringify({
				name: '@pluxel/native-fixture',
				version: '1.0.0',
				main: 'dist/index.cjs',
				types: 'dist/index.d.cts',
			}),
		)
		await writeFile(
			join(library, 'dist/index.d.cts'),
			'declare const native: string; export = native;\n',
		)
		await writeFile(join(library, 'dist/index.cjs'), "module.exports = require('../binding.cjs')")
		await writeFile(
			join(library, 'binding.cjs'),
			"module.exports = require('node:fs').readFileSync(require('node:path').join(__dirname, ['runtime', 'asset'].join('.')), 'utf8')",
		)
		await writeFile(join(library, 'runtime.asset'), 'RESIDUAL_NATIVE_LAYOUT_OK')
		const appSource = `import {createRequire} from 'node:module';
import {BasePlugin,Plugin} from '@pluxel/core';
import {plugin, defineHostApplication} from '@pluxel/host';
const ProbeConfig = {
 '~standard': {
  version: 1 as const,
  vendor: 'fixture',
  validate(value: unknown) {
   if (typeof value === 'object' && value !== null && typeof (value as { answer?: unknown }).answer === 'number') {
    return { value: { answer: (value as { answer: number }).answer } };
   }
   return { issues: [{ message: 'expected answer number' }] };
  },
  types: undefined as unknown as { input: { answer: number }; output: { answer: number } },
 },
};
@Plugin()
class Probe extends BasePlugin {
 declare static readonly $spec: typeof ProbeConfig;
 private readonly config = this.$use.config(ProbeConfig);
 protected init(){if(this.config.answer!==42) throw new Error('Standalone config was lost'); console.log('STANDALONE_CONFIG_AND_AUTOSTART_OK')}
}
export default defineHostApplication(() => ({
 plugins:[plugin(Probe, {autoStart:true,config:{answer:42}})],
 sources:[],
 policy:{startTimeoutMs:12345},
 async prepare({host}) {
  const policy=await host.policy.get();
  if(!policy.ok || policy.effective.startTimeoutMs!==12345) throw new Error('Standalone execution policy was lost');
  const native=createRequire(import.meta.url)(['@pluxel','native-fixture'].join('/'));
  if(native!=='RESIDUAL_NATIVE_LAYOUT_OK') throw new Error('Native library layout changed');
  console.log(native);
 }
}))`
		const entry = join(root, 'app.ts')
		const buildStandalone = () =>
			runPack({
				cwd: root,
				entry: 'app.ts',
				minify: false,
				plugins: [
					pluxelApplication({
						delivery: 'standalone',
						variant: 'headless',
						residualDependencies: { fullTrace: ['@pluxel/native-fixture'] },
					}),
				],
			})
		await writeFile(entry, appSource.replace('sources:[]', "sources:[{ file: './dynamic.mjs' }]"))
		await expect(buildStandalone()).rejects.toThrow('standalone delivery rejects sources')
		await writeFile(entry, appSource)
		await buildStandalone()
		const manifest = JSON.parse(await readFile(join(root, 'dist/pluxel-deployment.json'), 'utf8'))
		expect(manifest.server.runtimeClosure).toBe('bundled')
		expect(manifest.residualDependencies.packages).toEqual(['@pluxel/native-fixture'])
		await rename(join(root, 'dist'), deployed)
		await rm(root, { recursive: true, force: true })
		const child = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`const app = await import(${JSON.stringify(pathToFileURL(join(deployed, 'app.mjs')).href)}); await app.stop(); console.log('STANDALONE_RESIDUAL_CLOSED')`,
			],
			{ cwd: deployed, timeout: 30000 },
		)
		expect(child.stdout).toContain('RESIDUAL_NATIVE_LAYOUT_OK')
		expect(child.stdout).toContain('STANDALONE_CONFIG_AND_AUTOSTART_OK')
		expect(child.stdout).toContain('STANDALONE_RESIDUAL_CLOSED')
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}, 60000)

it('preserves native modules and shared framework identity with installed modules in a fresh Node process', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-production-bridge-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host', 'commands', 'services'])
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'native-modules-probe', version: '1.0.0', type: 'module' }),
		)
		const sources = join(root, 'mutable/entries')
		await mkdir(sources, { recursive: true })
		await mkdir(join(root, 'mutable/node_modules/installed'), { recursive: true })
		await mkdir(join(root, 'mutable/node_modules/@pluxel/core'), { recursive: true })
		await writeFile(
			join(root, 'mutable/node_modules/@pluxel/core/package.json'),
			JSON.stringify({
				name: '@pluxel/core',
				version: coreVersion,
				type: 'module',
				exports: { '.': './wrong.mjs', './toolchain': './wrong.mjs' },
			}),
		)
		await writeFile(
			join(root, 'mutable/node_modules/@pluxel/core/wrong.mjs'),
			'throw new Error("WRONG_CORE_COPY")',
		)
		await mkdir(join(root, 'mutable/node_modules/@pluxel/commands'), { recursive: true })
		await writeFile(
			join(root, 'mutable/node_modules/@pluxel/commands/package.json'),
			JSON.stringify({
				name: '@pluxel/commands',
				version: commandsVersion,
				type: 'module',
				exports: { './pluxel': './wrong.mjs' },
			}),
		)
		await writeFile(
			join(root, 'mutable/node_modules/@pluxel/commands/wrong.mjs'),
			'throw new Error("WRONG_COMMANDS_COPY")',
		)
		await writeFile(
			join(root, 'mutable/node_modules/installed/package.json'),
			JSON.stringify({ name: 'installed', type: 'module', exports: './index.mjs' }),
		)
		const address = {
			definition: {
				entry: { kind: 'package-root', packageName: 'installed' },
				exportName: 'Dynamic',
			},
			variant: 'default',
		}
		await writeFile(
			join(root, 'mutable/node_modules/installed/index.mjs'),
			`
import {BasePlugin,Plugin} from '@pluxel/core';
import {__setPluginDefinition} from '@pluxel/core/toolchain';
import {Commands} from '@pluxel/commands/pluxel';
class Dynamic extends BasePlugin { init(){ if (!Array.isArray(this.ctx.service(Commands).snapshot().descriptors)) throw new Error('MISSING_COMMANDS'); if (Commands !== globalThis.__frameworkCommands) throw new Error('COMMANDS_IDENTITY_MISMATCH'); process.stdout.write('DYNAMIC_STARTED\\n') } }
Plugin()(Dynamic); __setPluginDefinition(Dynamic,{abiVersion:4,kind:'plugin',definition:${JSON.stringify(address.definition)}}); export {Dynamic};
`,
		)
		await writeFile(join(sources, 'installed.mjs'), "export * from 'installed'")
		await writeFile(
			join(root, 'app.ts'),
			`import { Commands, commands } from '@pluxel/commands/pluxel';
import { elysia } from '@pluxel/services/elysia';
import { nodeModules } from '@pluxel/services/node';
import { resolve } from 'node:path';
import { defineHostApplication } from '@pluxel/host';
declare global { var __frameworkCommands: typeof Commands | undefined; }
export default defineHostApplication(startup => {
 const directories = (startup.env.SOURCE_DIRECTORIES ?? '').split(',').filter(Boolean)
 return {
  name: 'production-bridge',
  plugins: [],
  sources: directories.map(directory => ({ directory: resolve(startup.root, directory), include: ['*.mjs'] })),
  externalPlugins: [{ target: { definition: ${JSON.stringify(address.definition)}, variant: 'default' }, autoStart: true }],
  prepare: () => { globalThis.__frameworkCommands = Commands },
  services: [elysia(), commands(), nodeModules()],
 }
})
`,
		)
		await runPack({
			cwd: root,
			entry: 'app.ts',
			minify: false,
			plugins: [pluxelApplication({ delivery: 'modules', variant: 'headless' })],
		})
		const deployed = join(root, 'relocated')
		await rename(join(root, 'dist'), deployed)
		const child = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
import assert from 'node:assert/strict';

try {
 const { runHostApplication } = await import(${JSON.stringify(new URL('../../host/dist/index.mjs', import.meta.url).href)});
 globalThis.runtime = await runHostApplication({ entry: ${JSON.stringify(join(deployed, 'app.mjs'))}, startup: { root: ${JSON.stringify(root)}, mode: 'production', env: { SOURCE_DIRECTORIES: 'mutable/entries' }, bindings: {} }, sharedPackages: ['@pluxel/services','@pluxel/commands'] });
} finally { await globalThis.runtime?.close(); }
await assert.rejects(import(${JSON.stringify(pathToFileURL(join(root, 'mutable/node_modules/@pluxel/core/wrong.mjs')).href)}), /WRONG_CORE_COPY/);
console.log('NATIVE_MODULES_IDENTITY_OK');
`,
			],
			{ timeout: 30000 },
		)
		expect(child.stdout).toContain('DYNAMIC_STARTED')
		expect(child.stdout).toContain('NATIVE_MODULES_IDENTITY_OK')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60000)
