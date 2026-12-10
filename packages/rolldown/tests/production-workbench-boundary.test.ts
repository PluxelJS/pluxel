import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const exec = promisify(execFile)

it('bridges an installed target through a relocated Workbench application and diagnoses a wrong version', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-workbench-deployment-'))
	const put = async (path: string, value: string) => {
		const file = join(root, path)
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, value)
	}
	try {
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host', 'workbench']) {
			await symlink(
				fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
		}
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
__setPluginDefinition(Dynamic, { abiVersion: 3, kind: 'plugin', definition: { entry: { kind: 'package-root', packageName: 'installed-target' }, exportName: 'Dynamic' } })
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
 pluginNodes: [{ definition: { entry: { kind: 'package-root', packageName: 'installed-target' }, exportName: 'Dynamic' }, autoStart: true }],
}))
`,
		)
		const script = join(root, 'build.mts')
		await put(
			'build.mts',
			`
import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))}
import { pluxelApplication } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)}
await build({ cwd: ${JSON.stringify(root)}, entry: 'app.ts', minify: false, plugins: [pluxelApplication({ delivery: 'modules', variant: 'workbench' })], config: false })
`,
		)
		await exec(process.execPath, ['--import', import.meta.resolve('tsx'), script], {
			timeout: 60000,
			maxBuffer: 4 * 1024 * 1024,
		})
		const deployed = join(root, 'relocated')
		await rename(join(root, 'dist'), deployed)
		await rm(join(root, 'app.ts'))
		const bootstrap = await readFile(join(deployed, 'app.mjs'), 'utf8')
		expect(bootstrap).toContain('recordLoadedHostApplication')
		const run = async () =>
			await exec(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`

let runtime;
try {
 const { runHostApplication } = await import(${JSON.stringify(new URL('../../host/dist/index.mjs', import.meta.url).href)});
 runtime = await runHostApplication(${JSON.stringify(join(deployed, 'app.mjs'))}, { startup: { root: ${JSON.stringify(root)}, mode: 'production', env: {}, bindings: {} }, sharedPackages: ['@pluxel/workbench'] });
} finally { await runtime?.close() }
`,
				],
				{ timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
			)
		const applicationManifestFile = join(deployed, 'package.json')
		const deployedManifest = JSON.parse(await readFile(applicationManifestFile, 'utf8'))
		for (const version of [undefined, '0.13.0']) {
			await writeFile(
				applicationManifestFile,
				JSON.stringify({
					...deployedManifest,
					dependencies: { ...deployedManifest.dependencies, capnweb: version },
				}),
			)
			await expect(run()).rejects.toThrow(`dependencies.capnweb ${version ?? '<missing>'}`)
		}
		await writeFile(applicationManifestFile, JSON.stringify(deployedManifest))
		const compatible = await run()
		expect(compatible.stdout).toContain('WORKBENCH_TARGET_SHARED')
		await put(
			`${capnwebDirectory}/package.json`,
			JSON.stringify({
				name: 'capnweb',
				version: '0.13.0',
				type: 'module',
				exports: './index.mjs',
			}),
		)
		const rejected = run()
		await expect(rejected).rejects.toThrow(/installed-target.*resolved 0\.13\.0/)
		await expect(rejected).rejects.toThrow(`peerDependencies.capnweb ${capnwebVersion}`)
		await expect(rejected).rejects.toThrow(`Host capnweb supports ${capnwebVersion}`)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 90_000)
