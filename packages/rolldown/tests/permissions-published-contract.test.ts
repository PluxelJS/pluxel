import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertContractExports } from '@pluxel/test'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { build } from 'vite-plus/pack'
import { expect, it } from 'vitest'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace.ts'
import * as controlContracts from '../src/control/manifest'
import { pluginPackage } from '../src/index'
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
const { Perm, createPermContext, definePermissionSubject, defineRootPermissionScope, definePluginPermissions, ForbiddenError, parsePermissionActionName, parsePermissionActionPattern, permissions, permContext } = await import('@pluxel/services/permissions')
hooks.deregister()
assert.equal(typeof definePluginPermissions, 'function')
assert.equal(typeof defineRootPermissionScope, 'function')
assert.equal(parsePermissionActionName('reports.read'), 'reports.read')
assert.equal(parsePermissionActionPattern('reports.*'), 'reports.*')
assert.throws(() => parsePermissionActionName('reports.*'), TypeError)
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
  plugins: [plugin(Probe, { autoStart: true })], services: [permissions({ mode: 'allow-all', scopes: [channel] })],
  document: 'session',
})
await host.start()
assert.throws(() => host.ctx.service(Perm), { code: 'context_service_access_denied' })
assert.deepEqual(observedKeys, ['access', 'can', 'register'])
assert.equal(createPermContext('discord:42', { scopes: [channel.of(90071992547409921n)] }).get(channel), 90071992547409921n)
console.log(JSON.stringify(files))
`

const bundleConsumer = `
import assert from 'node:assert/strict'
import { rolldown, VERSION } from 'rolldown'

const output = {}
for (const name of ['token', 'scope', 'context', 'key', 'types']) {
  const bundle = await rolldown({ input: name + '.ts', platform: 'node' })
  try {
    const { output: files } = await bundle.write({ format: 'es', dir: 'bundled', entryFileNames: '[name].mjs' })
    output[name] = files.filter((file) => file.type === 'chunk').map((chunk) => ({
      declarations: Object.entries(chunk.modules)
        .filter(([id]) => id.endsWith('/dist/permissions/define.mjs'))
        .flatMap(([, module]) => module.renderedExports),
      modules: Object.keys(chunk.modules),
      imports: [...chunk.imports, ...chunk.dynamicImports],
    }))
  } finally {
    await bundle.close()
  }
}
assert.equal((await import('./bundled/token.mjs')).Perm.access, 'owner')
assert.equal((await import('./bundled/scope.mjs')).channel.scopeId, 'discord.channel')
const { context } = await import('./bundled/context.mjs')
assert.equal(context.subjectKey, 'job:nightly')
const { entry } = await import('./bundled/key.mjs')
assert.ok(entry && Object.isFrozen(entry))
assert.equal((await import('./bundled/types.mjs')).subject(context), 'job:nightly')
console.log(JSON.stringify({ version: VERSION, output }))
`

const scriptConsumer = `
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runHostApplication } from '@pluxel/host'
import { createNodeScriptOwner } from '@pluxel/host/internal/agent/node'

const artifact = JSON.parse(await readFile('script.json', 'utf8'))
for (const installed of [true, false]) {
  await using host = await runHostApplication({
    entry: 'app.mjs',
    startup: { root: process.cwd(), mode: 'production', env: { PERMISSIONS: installed ? 'on' : 'off' }, bindings: {} },
    sharedPackages: ['@pluxel/services'],
  })
  const { PermRef } = await import('./bare-ref.mjs')
  assert.throws(() => host.ctx.service(PermRef), { code: 'context_service_access_denied' })
  assert.equal(globalThis.__probeCtx.service(PermRef) !== undefined, installed)
  await using owner = createNodeScriptOwner({ ctx: host.ctx })
  await owner.executor.submit({ runId: 'check', code: artifact }, 'admin:alice')
  const result = await owner.executor.settled('check', 'admin:alice')
  assert.equal(result.state, 'succeeded', JSON.stringify(result))
  assert.deepEqual(result.value, { rootDenied: true, installed })
}
`

const sources = {
	token: `export { Perm } from '${permissions}'\n`,
	scope: `import { defineRootPermissionScope } from '${permissions}'\nexport const channel = defineRootPermissionScope({ key: 'discord.channel', type: BigInt })\n`,
	context: `import { createPermContext } from '${permissions}'\nexport const context = createPermContext('job:nightly')\n`,
	key: `import { createPermContext, permContext } from '${permissions}'\nexport const entry = permContext.of(createPermContext('job:nightly'))\n`,
	types: `import type { Perm } from '${permissions}'\nexport const subject = (context: Perm.Context) => context.subjectKey\n`,
}

type Chunk = { declarations: string[]; modules: string[]; imports: string[] }

it('imports the published permissions subpath without evaluating the owning Plugin', async () => {
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({
			name: '@fixture/reports',
			version: '1.0.0',
			type: 'module',
			exports: {
				'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
				'./permissions': {
					'@pluxel/hmr': './src/permissions.ts',
					default: './dist/permissions.mjs',
				},
			},
			peerDependencies: { '@pluxel/core': '*', '@pluxel/services': '*' },
		}),
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				module: 'ESNext',
				moduleResolution: 'bundler',
				experimentalDecorators: true,
			},
			include: ['src'],
		}),
		'src/index.ts': `
import { BasePlugin, Plugin } from '@pluxel/core'
import { Perm } from '@pluxel/services/permissions'
import { reportPerms } from './permissions'
console.log('implementation')
export { reportPerms }
@Plugin()
export class Reports extends BasePlugin {
  protected override init() { this.ctx.service(Perm).register(reportPerms) }
}
`,
		'src/permissions.ts': `
import { definePluginRef } from '@pluxel/core'
import { definePluginPermissions } from '@pluxel/services/permissions'
import type { Reports } from './index'
const ReportsRef = definePluginRef<Reports>()
export const reportPerms = definePluginPermissions(ReportsRef, {
  scopes: { project: { type: String } },
  actions: { read: { description: 'Read reports', defaultEffect: 'deny', scopes: ['project'] } },
})
`,
		'consumer.mjs': `
import assert from 'node:assert/strict'
import { reportPerms } from '@fixture/reports/permissions'
assert.equal(reportPerms.scopes.project.scopeId, 'package:@fixture/reports::Reports#project')
console.log('contract')
const root = await import('@fixture/reports')
assert.equal(reportPerms, root.reportPerms)
assert.equal(reportPerms.definition, reportPerms.actions.read.definition)
assert.deepEqual(reportPerms.definition, root.Reports.definitionAddress())
`,
	})
	await linkPublishedWorkspacePackages(fixture.path, ['core', 'host', 'services'])
	const result = await build({
		cwd: fixture.path,
		config: false,
		report: false,
		logLevel: 'silent',
		entry: { index: 'src/index.ts', permissions: 'src/permissions.ts' },
		plugins: [pluginPackage({ root: fixture.path, log: () => {} })],
	})
	await Promise.all(result.bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
	const check = () =>
		assertContractExports({
			root: fixture.path,
			subpath: './permissions',
			exports: ['reportPerms'],
		})
	await check()
	const stdout = await run(process.execPath, ['consumer.mjs'], fixture.path)
	expect(stdout.trim().split(/\r?\n/)).toEqual(['contract', 'implementation'])

	// The probe observes actual published JS, including an indirect import added after bundling.
	const published = join(fixture.path, 'dist/permissions.mjs')
	await writeFile(join(fixture.path, 'dist/messages.mjs'), "import './index.mjs'\n")
	await writeFile(published, "import './messages.mjs'\n" + (await readFile(published, 'utf8')))
	await expect(check()).rejects.toThrow(
		'@fixture/reports/permissions -> ./messages.mjs -> ./index.mjs',
	)
}, 60_000)

it('verifies Permissions published ESM isolation, tree-shaking, NodeNext declarations, lowering, and script compilation', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-permissions-contract-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host', 'services'], { copyControl: true })
		const nodeTypesTarget = join(root, 'node_modules/@types/node')
		await mkdir(dirname(nodeTypesTarget), { recursive: true })
		await Promise.all([
			symlink(join(workspace, 'packages/core/node_modules/@types/node'), nodeTypesTarget, 'dir'),
			symlink(
				join(workspace, 'packages/rolldown/node_modules/rolldown'),
				join(root, 'node_modules/rolldown'),
				'dir',
			),
			writeFile(
				join(root, 'package.json'),
				JSON.stringify({
					name: 'published-permissions-consumer',
					private: true,
					type: 'module',
				}),
			),
		])
		const { version: rolldownVersion } = JSON.parse(
			await readFile(
				join(workspace, 'packages/rolldown/node_modules/rolldown/package.json'),
				'utf8',
			),
		) as { version: string }

		const installed = join(root, 'node_modules/@pluxel/services')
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
		// Rolldown tracks original export names even when the package minifies local bindings.
		for (const [name, chunks] of Object.entries(output)) {
			expect(chunks.flatMap(({ declarations }) => declarations)).toEqual(
				name === 'scope' ? ['defineRootPermissionScope'] : [],
			)
		}
		expect(output.types.flatMap(({ modules }) => modules)).toEqual([join(root, 'types.ts')])
		expect(output.types.flatMap(({ imports }) => imports)).toEqual([])

		const typeProbe = await readFile(
			join(workspace, 'packages/services/tests/services/permissions-values.typecheck.ts'),
			'utf8',
		)
		await writeFile(join(root, 'typecheck.ts'), typeProbe)
		await writeFile(
			join(root, 'declarations.ts'),
			`import { type BasePlugin, definePluginRef } from '@pluxel/core'\nimport { createPermContext, definePermissionSubject, defineRootPermissionScope, definePluginPermissions, permContext } from '${permissions}'\ndeclare class ReportPlugin extends BasePlugin {}\nconst ReportRef = definePluginRef<ReportPlugin>()\nexport const channel = defineRootPermissionScope({ key: 'discord.channel', type: BigInt })\nexport const subject = definePermissionSubject('discord', BigInt)\nexport const perms = definePluginPermissions(ReportRef, { scopes: { 'project': { type: String } }, actions: { read: { defaultEffect: 'allow', description: 'Read', scopes: ['project'] } } })\nexport const ownedScope = perms.scopes.project\nexport const actions = perms.actions\nexport const context = createPermContext('job:nightly')\nexport const entry = permContext.of(context)\n`,
		)
		await writeFile(
			join(root, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: {
					target: 'ESNext',
					module: 'NodeNext',
					// Published declarations must bring their own platform types into scope.
					types: [],
					noEmit: false,
					declaration: true,
					emitDeclarationOnly: true,
					outDir: './emitted',
					strict: true,
					isolatedModules: true,
					verbatimModuleSyntax: true,
				},
				files: [
					'typecheck.ts',
					'declarations.ts',
					...Object.keys(sources).map((name) => `${name}.ts`),
				],
			}),
		)
		await run(
			join(workspace, 'node_modules/.bin/tsc'),
			['-p', 'tsconfig.json', '--pretty', 'false'],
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
				access: 'owner',
			}),
		)
		const scriptRoot = join(root, 'script')
		await mkdir(scriptRoot)
		const scriptFile = join(scriptRoot, 'optional.ts')
		await writeFile(
			scriptFile,
			`import { defineServiceRef } from '@pluxel/core'
import type { Context, RootContext } from '@pluxel/core'
import type { PermInstance } from '@pluxel/services/control'
const PermRef = defineServiceRef<PermInstance>()
export default ({ ctx }: { ctx: RootContext }) => {
  let rootDenied = false
  try {
    // @ts-expect-error Perm is owner-only and unavailable on RootContext.
    ctx.service(PermRef)
  } catch (error) {
    rootDenied = (error as { code?: unknown })?.code === 'context_service_access_denied'
  }
  const ownerCtx = (globalThis as { __probeCtx?: Context }).__probeCtx!
  return { rootDenied, installed: ownerCtx.service(PermRef) !== undefined }
}
`,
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
			`import { BasePlugin, Plugin } from '@pluxel/core'
import { __setPluginDefinition } from '@pluxel/core/toolchain'
import { defineHostApplication, plugin } from '@pluxel/host'
import { permissions } from '${permissions}'
class Probe extends BasePlugin {
  init() { globalThis.__probeCtx = this.ctx }
}
Plugin()(Probe)
__setPluginDefinition(Probe, {
  abiVersion: 4,
  kind: 'plugin',
  definition: { entry: { kind: 'source-entry', sourceSpace: 'app', path: 'app.mjs' }, exportName: 'Probe' },
})
export default defineHostApplication(({ env }) => ({
  plugins: [plugin(Probe, { autoStart: true })], document: 'session',
  services: env.PERMISSIONS === 'on' ? [permissions({ mode: 'allow-all' })] : [],
}))
`,
		)
		await writeFile(join(root, 'script.mjs'), scriptConsumer)
		await run(process.execPath, ['script.mjs'], root)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60_000)
