import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { publishPackageClosure, repositoryPackages } from '../../../scripts/repository-packages.mjs'
import * as controlContracts from '../src/control/manifest'
import { compileScript } from '../src/scripts'
import { lowerServiceModule } from '../src/service-semantics'

const workspace = fileURLToPath(new URL('../../../', import.meta.url))
const execFile = promisify(execFileCallback)
const permissions = '@pluxel/services/permissions'
const unwanted =
	/plugin-permissions|@pluxel[+/]commands|drizzle|sqlite|libsql|workbench|@mantine|(?:^|\/)react(?:-dom)?(?:\/|$)/i

async function run(file: string, args: string[], cwd: string): Promise<string> {
	try {
		const { stdout } = await execFile(file, args, {
			cwd,
			timeout: 90_000,
			maxBuffer: 12 * 1024 * 1024,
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
const { Perm, createPermContext, definePermissionSubject, defineRootPermissionScope, definePluginPermissions, ForbiddenError, permissions, permContext } = await import('@pluxel/services/permissions')
hooks.deregister()
assert.equal(typeof definePluginPermissions, 'function')
assert.equal(typeof defineRootPermissionScope, 'function')
assert.equal(ForbiddenError, (await import('@pluxel/core/better-result')).ForbiddenError)
assert.equal(definePermissionSubject('discord', BigInt).key(42n), 'discord:42')
const denied = new ForbiddenError({ message: 'Denied' })
assert.equal(denied._tag, 'ForbiddenError')
assert.ok(ForbiddenError.is(denied))
assert.equal(createPermContext('job:nightly').subjectKey, 'job:nightly')
assert.equal(permContext.name, 'permissions.context')
assert.ok(Object.isFrozen(permContext.of(createPermContext('job:nightly'))))
assert.throws(() => permContext.of({subjectKey: 'job:nightly'}), TypeError)
await assert.rejects(import('@pluxel/services/permissions/define'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })

const { createHost } = await import('@pluxel/host')
const channel = defineRootPermissionScope('discord.channel', BigInt)
await using host = await createHost({
  plugins: [], services: [permissions({ mode: 'allow-all', scopes: [channel] })],
  document: false,
})
await host.start()
assert.deepEqual(Object.keys(host.ctx.service(Perm)).sort(), ['access', 'can', 'register'])
assert.equal(createPermContext('discord:42', { scopes: [channel.of(90071992547409921n)] }).get(channel), 90071992547409921n)
console.log(JSON.stringify(files))
`

const bundleConsumer = `
import { rolldown, VERSION } from 'rolldown'

const output = {}
for (const name of ['token', 'scope', 'context', 'key', 'types']) {
  const bundle = await rolldown({ input: name + '.ts', platform: 'node' })
  try {
    const { output: files } = await bundle.generate({ format: 'es' })
    output[name] = files.filter((file) => file.type === 'chunk').map((chunk) => ({
      code: chunk.code,
      bytes: Buffer.byteLength(chunk.code),
      modules: Object.keys(chunk.modules),
      imports: [...chunk.imports, ...chunk.dynamicImports],
    }))
  } finally {
    await bundle.close()
  }
}
console.log(JSON.stringify({ version: VERSION, output }))
`

const scriptConsumer = `
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runHostApplication } from '@pluxel/host'
import { createNodeScriptOwner } from '@pluxel/host/internal/agent/node'

const artifact = JSON.parse(await readFile('script.json', 'utf8'))
for (const installed of [true, false]) {
  await using host = await runHostApplication('app.mjs', {
    startup: { root: process.cwd(), mode: 'production', env: { PERMISSIONS: installed ? 'on' : 'off' }, bindings: {} },
    sharedPackages: ['@pluxel/services'],
  })
  const { PermRef } = await import('./bare-ref.mjs')
  assert.equal(host.ctx.service(PermRef) !== undefined, installed)
  await using owner = createNodeScriptOwner({ ctx: host.ctx })
  await owner.executor.submit({ runId: 'check', code: artifact }, 'admin:alice')
  const result = await owner.executor.settled('check', 'admin:alice')
  assert.equal(result.state, 'succeeded', JSON.stringify(result))
  assert.deepEqual(result.value, { installed })
}
`

const sources = {
	token: `export { Perm } from '${permissions}'\n`,
	scope: `import { defineRootPermissionScope } from '${permissions}'\nexport const channel = defineRootPermissionScope('discord.channel', BigInt)\n`,
	context: `import { createPermContext } from '${permissions}'\nexport const context = createPermContext('job:nightly')\n`,
	key: `import { createPermContext, permContext } from '${permissions}'\nexport const entry = permContext.of(createPermContext('job:nightly'))\n`,
	types: `import type { Perm } from '${permissions}'\nexport const subject = (context: Perm.Context) => context.subjectKey\n`,
}

type Chunk = { code: string; bytes: number; modules: string[]; imports: string[] }

it('consumes the Permissions ESM, native brands, and service contracts from real tarballs', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-published-permissions-'))
	try {
		const selected = publishPackageClosure(repositoryPackages, ['@pluxel/services'])
		const overrides: Record<string, string> = {}
		const dependencies: Record<string, string> = {}
		for (const { packageRoot, manifest } of selected) {
			const archive = join(root, `${manifest.name.replace(/^@/, '').replaceAll('/', '-')}.tgz`)
			await run('pnpm', ['pack', '--out', archive], packageRoot)
			overrides[manifest.name] = `file:${archive}`
			dependencies[manifest.name] = manifest.version
		}
		const { version: nodeTypes } = JSON.parse(
			await readFile(
				join(workspace, 'packages/core/node_modules/@types/node/package.json'),
				'utf8',
			),
		)
		const { version: rolldownVersion } = JSON.parse(
			await readFile(
				join(workspace, 'packages/rolldown/node_modules/rolldown/package.json'),
				'utf8',
			),
		)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({
				name: 'published-permissions-consumer',
				private: true,
				type: 'module',
				dependencies,
				devDependencies: { '@types/node': nodeTypes, rolldown: rolldownVersion },
			}),
		)
		await writeFile(
			join(root, 'pnpm-workspace.yaml'),
			JSON.stringify({ packages: ['.'], overrides }),
		)
		await run('pnpm', ['install', '--ignore-scripts', '--prefer-offline'], root)
		const installed = await realpath(join(root, 'node_modules/@pluxel/services'))
		expect(installed.startsWith(root + '/')).toBe(true)
		expect(await readdir(installed)).not.toContain('src')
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
		expect(loads.filter((file) => unwanted.test(file))).toEqual([])

		for (const [name, code] of Object.entries(sources))
			await writeFile(join(root, `${name}.ts`), code)
		await writeFile(join(root, 'bundle.mjs'), bundleConsumer)
		const { version, output }: { version: string; output: Record<keyof typeof sources, Chunk[]> } =
			JSON.parse(await run(process.execPath, ['bundle.mjs'], root))
		expect(version).toBe(rolldownVersion)
		for (const chunks of Object.values(output)) {
			expect(chunks.length).toBeGreaterThan(0)
			expect(
				chunks
					.flatMap(({ modules, imports }) => modules.concat(imports))
					.filter((file) => unwanted.test(file)),
			).toEqual([])
		}
		const emitted = (name: keyof typeof sources) => output[name].map(({ code }) => code).join('\n')
		expect(emitted('token')).toMatch(/Perm/)
		expect(emitted('token')).not.toMatch(
			/function (defineRootPermissionScope|definePermissionSubject|definePluginPermissions)\b/,
		)
		expect(emitted('scope')).toMatch(/function defineRootPermissionScope\b/)
		expect(emitted('scope')).not.toMatch(
			/function (definePermissionSubject|definePluginPermissions)\b/,
		)
		expect(emitted('context')).toMatch(/function createPermContext\b/)
		expect(emitted('context')).not.toMatch(
			/function (defineRootPermissionScope|definePermissionSubject|definePluginPermissions)\b/,
		)
		expect(emitted('key')).toContain('permissions.context')
		expect(emitted('types')).toContain('context.subjectKey')
		expect(output.types.flatMap(({ modules }) => modules)).toEqual([join(root, 'types.ts')])
		expect(output.types.flatMap(({ imports }) => imports)).toEqual([])

		const typeProbe = await readFile(
			join(workspace, 'packages/services/tests/services/permissions-values.typecheck.ts'),
			'utf8',
		)
		await writeFile(join(root, 'typecheck.ts'), typeProbe)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ESNext',
					module: 'NodeNext',
					noEmit: true,
					strict: true,
					isolatedModules: true,
					verbatimModuleSyntax: true,
				},
				files: ['typecheck.ts', ...Object.keys(sources).map((name) => `${name}.ts`)],
			}),
		)
		await run(
			join(workspace, 'node_modules/.bin/tsc'),
			['-p', 'tsconfig.json', '--pretty', 'false'],
			root,
		)
		await writeFile(
			join(root, 'declarations.ts'),
			`import type { BasePlugin } from '@pluxel/core'\nimport { createPermContext, definePermissionSubject, defineRootPermissionScope, definePluginPermissions, permContext } from '${permissions}'\ndeclare class ReportPlugin extends BasePlugin {}\nexport const channel = defineRootPermissionScope('discord.channel', BigInt)\nexport const subject = definePermissionSubject('discord', BigInt)\nexport const perms = definePluginPermissions(ReportPlugin, { scopes: { 'project': { type: String } }, actions: { read: { defaultEffect: 'allow', description: 'Read', scopes: ['project'] } } })\nexport const ownedScope = perms.scopes.project\nexport const actions = perms.actions\nexport const context = createPermContext('job:nightly')\nexport const entry = permContext.of(context)\n`,
		)
		await writeFile(
			join(root, 'tsconfig.emit.json'),
			JSON.stringify({
				extends: './tsconfig.json',
				compilerOptions: {
					noEmit: false,
					declaration: true,
					emitDeclarationOnly: true,
					outDir: './emitted',
				},
				files: ['declarations.ts'],
			}),
		)
		await run(
			join(workspace, 'node_modules/.bin/tsc'),
			['-p', 'tsconfig.emit.json', '--pretty', 'false'],
			root,
		)
		const declarations = await readFile(join(root, 'emitted/declarations.d.ts'), 'utf8')
		for (const name of [
			'channel',
			'ownedScope',
			'subject',
			'actions',
			'perms',
			'context',
			'entry',
		]) {
			expect(declarations).toContain(`export declare const ${name}:`)
		}
		expect(declarations).not.toMatch(/node_modules|@pluxel\/services\/dist|permissions\/define/)

		const lowered = await lowerServiceModule({
			id: join(root, 'typecheck.ts'),
			code: `import { defineServiceRef } from '@pluxel/core'\nimport type { Perm } from '${permissions}'\nconst PermRef = defineServiceRef<Perm>()\n`,
			resolve: async () => nativeEntry,
			controlContracts,
			canonicalSourceEntry: async () => {
				throw new Error('Expected the published Perm address')
			},
			error: (message) => {
				throw new Error(message)
			},
		})
		expect(lowered.replacements[0]?.text).toContain(
			JSON.stringify({
				format: 1,
				definition: {
					entry: {
						kind: 'package-subpath',
						packageName: '@pluxel/services',
						subpath: './permissions',
					},
					exportName: 'Perm',
				},
				access: 'all',
			}),
		)
		const scriptRoot = join(root, 'script')
		await mkdir(scriptRoot)
		const scriptFile = join(scriptRoot, 'optional.ts')
		await writeFile(
			scriptFile,
			`import { defineServiceRef } from '@pluxel/core'\nimport type { RootContext } from '@pluxel/core'\nimport type { PermInstance } from '@pluxel/services/control'\nconst PermRef = defineServiceRef<PermInstance>()\nexport default ({ ctx }: { ctx: RootContext }) => ({ installed: ctx.service(PermRef) !== undefined })\n`,
		)
		// The package-wide control entry also describes database and HTTP services with optional peers.
		await writeFile(
			join(scriptRoot, 'tsconfig.json'),
			JSON.stringify({
				extends: '../tsconfig.json',
				compilerOptions: { skipLibCheck: true },
				files: ['optional.ts'],
			}),
		)
		const script = await compileScript({ file: scriptFile })
		expect(script.code).toMatch(/"contract":\s*"sha256:[0-9a-f]{64}"/)
		expect(script.code).toMatch(/"exportName":\s*"Perm"/)
		expect(script.code).not.toContain('createPermContext')
		await writeFile(join(root, 'script.json'), JSON.stringify(script))
		await writeFile(
			join(root, 'bare-ref.mjs'),
			`import { __defineServiceRef as __pluxelDefineServiceRef } from '@pluxel/core/toolchain'\nexport const PermRef = ${lowered.replacements[0]!.text}\n`,
		)
		await writeFile(
			join(root, 'app.mjs'),
			`import { defineHostApplication } from '@pluxel/host'\nimport { permissions } from '${permissions}'\nexport default defineHostApplication(({ env }) => ({\n  plugins: [], document: false,\n  services: env.PERMISSIONS === 'on' ? [permissions({ mode: 'allow-all' })] : [],\n}))\n`,
		)
		await writeFile(join(root, 'script.mjs'), scriptConsumer)
		await run(process.execPath, ['script.mjs'], root)

		process.stdout.write(
			`Permissions Rolldown ${version} ${JSON.stringify(
				Object.fromEntries(
					Object.entries(output).map(([name, chunks]) => [
						name,
						chunks.map(({ bytes, imports }) => ({ bytes, imports })),
					]),
				),
			)}\n`,
		)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 120_000)
