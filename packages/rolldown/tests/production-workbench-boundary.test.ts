import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'vite-plus/pack'
import { expect, it } from 'vitest'
import { pluxelApplication } from '../src/index.ts'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace.ts'

const exec = promisify(execFile)

it('bridges an installed target through a relocated Workbench application and diagnoses a wrong version', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-workbench-deployment-'))
	const put = async (path: string, value: string) => {
		const file = join(root, path)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, value)
	}
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host', 'workbench'])
		const { version: capnwebVersion } = JSON.parse(
			await readFile(
				new URL('../../host/node_modules/capnweb/package.json', import.meta.url),
				'utf8',
			),
		) as { version: string }
		await put(
			'package.json',
			JSON.stringify({
				name: 'workbench-deployment-probe',
				type: 'module',
				dependencies: { capnweb: capnwebVersion },
			}),
		)
		await symlink(
			fileURLToPath(new URL('../../host/node_modules/capnweb/', import.meta.url)),
			join(root, 'node_modules/capnweb'),
			'dir',
		)
		await put(
			'mutable/node_modules/installed-target/package.json',
			JSON.stringify({
				name: 'installed-target',
				type: 'module',
				exports: './index.mjs',
				pluxel: { workbenchCapnweb: capnwebVersion },
				peerDependencies: { capnweb: capnwebVersion },
			}),
		)
		await put(
			'mutable/node_modules/installed-target/index.mjs',
			`
import { BasePlugin, Plugin } from '@pluxel/core'
import { __setPluginDefinition } from '@pluxel/core/toolchain'
import { RpcTarget } from 'capnweb'
class Dynamic extends BasePlugin {
 init() {
  if (RpcTarget !== globalThis.__hostRpcTarget) throw new Error('WORKBENCH_TARGET_IDENTITY_MISMATCH')
  process.stdout.write('WORKBENCH_TARGET_SHARED\\n')
 }
}
Plugin()(Dynamic)
__setPluginDefinition(Dynamic, { abiVersion: 4, kind: 'plugin', definition: { entry: { kind: 'package-root', packageName: 'installed-target' }, exportName: 'Dynamic' } })
export { Dynamic }
`,
		)
		const capnwebDirectory = 'mutable/node_modules/installed-target/node_modules/capnweb'
		await put(
			`${capnwebDirectory}/package.json`,
			JSON.stringify({
				name: 'capnweb',
				version: capnwebVersion,
				type: 'module',
				exports: './index.mjs',
			}),
		)
		await put(`${capnwebDirectory}/index.mjs`, 'export class RpcTarget {}')
		await put('mutable/entries/installed.mjs', "export * from 'installed-target'")
		await put(
			'app.ts',
			`
import { defineHostApplication } from '@pluxel/host'
import { workbenchService } from '@pluxel/workbench/service'
import { WorkbenchHost } from '@pluxel/workbench/server'
export default defineHostApplication(() => ({
 name: 'workbench-boundary',
 plugins: [],
 services: [workbenchService()],
 sources: [{ directory: ${JSON.stringify(join(root, 'mutable/entries'))}, include: ['*.mjs'] }],
 prepare: ({ host }) => {
  const session = host.ctx.service(WorkbenchHost).createSession({ provider: 'probe', subject: 'reader' }, () => {})
  globalThis.__hostRpcTarget = Object.getPrototypeOf(session.target.constructor)
  session.dispose()
 },
 externalPlugins: [{ target: { definition: { entry: { kind: 'package-root', packageName: 'installed-target' }, exportName: 'Dynamic' }, variant: 'default' }, autoStart: true }],
}))
`,
		)
		const { bundles } = await build({
			cwd: root,
			entry: 'app.ts',
			minify: false,
			report: false,
			logLevel: 'silent',
			plugins: [pluxelApplication({ delivery: 'modules', variant: 'workbench' })],
			config: false,
		})
		await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const deployed = join(root, 'relocated')
		await rename(join(root, 'dist'), deployed)
		await rm(join(root, 'app.ts'))
		const bootstrap = await readFile(join(deployed, 'app.mjs'), 'utf8')
		expect(bootstrap).toContain('recordLoadedHostApplication')

		const applicationManifestFile = join(deployed, 'package.json')
		const targetCapnwebManifestFile = join(root, capnwebDirectory, 'package.json')
		const runner = await exec(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
const { runHostApplication } = await import(${JSON.stringify(new URL('../../host/dist/index.mjs', import.meta.url).href)})
const appEntry = ${JSON.stringify(join(deployed, 'app.mjs'))}
const appManifestFile = ${JSON.stringify(applicationManifestFile)}
const deployedManifest = JSON.parse(await readFile(appManifestFile, 'utf8'))

const run = async () => {
 let runtime
 try {
  runtime = await runHostApplication({
   entry: appEntry,
   startup: { root: ${JSON.stringify(root)}, mode: 'production', env: {}, bindings: {} },
   sharedPackages: ['@pluxel/workbench'],
  })
 } finally {
  await runtime?.close()
 }
}

for (const version of [undefined, '0.13.0']) {
 await writeFile(appManifestFile, JSON.stringify({
  ...deployedManifest,
  dependencies: { ...deployedManifest.dependencies, capnweb: version },
 }))
 await assert.rejects(run(), (error) => {
  assert.match(String(error), new RegExp('dependencies\\\\.capnweb ' + (version ?? '<missing>').replace('.', '\\\\.')))
  return true
 })
}

await writeFile(appManifestFile, JSON.stringify(deployedManifest))
await run()
console.log('WORKBENCH_BOUNDARY_COMPATIBLE_OK')
`,
			],
			{ timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
		)
		expect(runner.stdout).toContain('WORKBENCH_TARGET_SHARED')
		expect(runner.stdout).toContain('WORKBENCH_BOUNDARY_COMPATIBLE_OK')

		// Incompatible installed-target capnweb must run in a fresh Node process so ESM linking is uncached.
		await writeFile(
			targetCapnwebManifestFile,
			JSON.stringify({
				name: 'capnweb',
				version: '0.13.0',
				type: 'module',
				exports: './index.mjs',
			}),
		)
		const rejected = exec(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
let runtime
try {
 const { runHostApplication } = await import(${JSON.stringify(new URL('../../host/dist/index.mjs', import.meta.url).href)})
 runtime = await runHostApplication({
  entry: ${JSON.stringify(join(deployed, 'app.mjs'))},
  startup: { root: ${JSON.stringify(root)}, mode: 'production', env: {}, bindings: {} },
  sharedPackages: ['@pluxel/workbench'],
 })
} finally {
 await runtime?.close()
}
`,
			],
			{ timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
		)
		await expect(rejected).rejects.toThrow(/installed-target.*resolved 0\.13\.0/)
		await expect(rejected).rejects.toThrow(`peerDependencies.capnweb ${capnwebVersion}`)
		await expect(rejected).rejects.toThrow(`Host capnweb supports ${capnwebVersion}`)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)
