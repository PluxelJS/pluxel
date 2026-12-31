import { execFile as execFileCallback } from 'node:child_process'
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { packRequiredLocalPackages } from '../_helpers/published-workspace.ts'

const workspace = fileURLToPath(new URL('../../../../', import.meta.url))
const execFile = promisify(execFileCallback)
const unwantedLoaded =
	/plugin-permissions|@pluxel[+/]commands|drizzle|sqlite|libsql|workbench|@mantine|(?:^|\/)react(?:-dom)?(?:\/|$)/i
const unwantedInstalled =
	/^(?:@pluxel\+(?:commands|workbench)@|drizzle-kit@|elysia@|react(?:-dom)?@|@mantine\+|pg@|@electric-sql\+pglite@|@libsql\+|libsql@)/

async function run(file: string, args: string[], cwd: string): Promise<string> {
	try {
		const { stdout } = await execFile(file, args, {
			cwd,
			timeout: 90_000,
			maxBuffer: 4 * 1024 * 1024,
		})
		return stdout
	} catch (cause) {
		const error = cause as Error & { stdout?: string; stderr?: string }
		throw new Error(`${error.message}\n${error.stdout ?? ''}\n${error.stderr ?? ''}`, { cause })
	}
}

const nativeConsumer = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

assert.throws(() => import.meta.resolve('@pluxel/commands'), { code: 'ERR_MODULE_NOT_FOUND' })
const files = []
const hooks = registerHooks({ load(url, context, next) { files.push(url); return next(url, context) } })
const { Perm, createPermContext, defineRootPermissionScope, ForbiddenError, permissions } = await import('@pluxel/services/permissions')
hooks.deregister()
assert.equal(ForbiddenError, (await import('@pluxel/core/better-result')).ForbiddenError)
await assert.rejects(import('@pluxel/services/permissions/define'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })

const { BasePlugin, Plugin } = await import('@pluxel/core')
const { __setPluginDefinition } = await import('@pluxel/core/toolchain')
const { createHost, plugin } = await import('@pluxel/host')
let observedKeys
class Probe extends BasePlugin {
  init() {
    observedKeys = Object.keys(this.ctx.service(Perm)).sort()
  }
}
Plugin()(Probe)
__setPluginDefinition(Probe, {
  abiVersion: 4,
  kind: 'plugin',
  definition: { entry: { kind: 'source-entry', sourceSpace: 'app', path: 'native.mjs' }, exportName: 'Probe' },
})
const channel = defineRootPermissionScope({ key: 'discord.channel', type: BigInt })
await using host = await createHost({
  plugins: [plugin(Probe, { autoStart: true })],
  services: [permissions({ mode: 'allow-all', scopes: [channel] })],
  document: 'session',
})
await host.start()
assert.throws(() => host.ctx.service(Perm), { code: 'context_service_access_denied' })
assert.deepEqual(observedKeys, ['access', 'can', 'register'])
assert.equal(createPermContext('discord:42', { scopes: [channel.of(90071992547409921n)] }).get(channel), 90071992547409921n)
console.log(JSON.stringify(files))
`

it('installs @pluxel/services from real tarballs without optional peers and keeps drizzle unloaded on permissions import', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-published-permissions-'))
	try {
		const packed = await packRequiredLocalPackages(['@pluxel/services'], {
			outDir: root,
			concurrency: 4,
		})
		const overrides: Record<string, string> = {}
		const dependencies: Record<string, string> = {}
		for (const { manifest, tarball } of packed) {
			overrides[manifest.name] = `file:${tarball}`
			dependencies[manifest.name] = manifest.version
		}
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'published-permissions-consumer',
				private: true,
				type: 'module',
				dependencies,
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides }),
		)
		await run('pnpm', ['install', '--ignore-scripts', '--prefer-offline'], root)

		const installed = await realpath(join(root, 'node_modules/@pluxel/services'))
		expect(installed.startsWith(root + '/')).toBe(true)
		expect(installed).not.toContain(workspace)
		expect(await readdir(installed)).not.toContain('src')

		const pnpmStoreEntries = await readdir(join(root, 'node_modules/.pnpm'))
		expect(pnpmStoreEntries.filter((entry) => unwantedInstalled.test(entry))).toEqual([])

		const nativeEntry = join(installed, 'dist/permissions.mjs')
		expect(await readFile(nativeEntry, 'utf8')).toMatch(
			/from\s*["']\.\/permissions\/define\.mjs["']/,
		)
		expect(await readdir(join(installed, 'dist/permissions'))).toEqual(
			expect.arrayContaining(['define.mjs', 'define.d.mts']),
		)

		await writeFile(join(root, 'native.mjs'), nativeConsumer)
		const loads: string[] = JSON.parse(await run(process.execPath, ['native.mjs'], root))
		expect(loads.some((file) => file.endsWith('/dist/permissions/define.mjs'))).toBe(true)
		expect(loads.filter((file) => unwantedLoaded.test(file))).toEqual([])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 120_000)
