import { mkdtemp, mkdir, writeFile, readFile, rename, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { build } from 'vite-plus/pack'
import { pluxelApplication } from '@pluxel/rolldown'
import { inspectDistribution } from '../src/distribution'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { linkPublishedWorkspacePackages } from './_helpers/published-workspace'

async function runPack(options: Parameters<typeof build>[0]): Promise<void> {
	const { bundles } = await build({
		report: false,
		logLevel: 'silent',
		...options,
		config: false,
	})
	await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
}

it.each(['standalone', 'modules'] as const)(
	'enforces correctness rules in %s delivery with logging disabled',
	async (delivery) => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({
				name: 'lint-application',
				type: 'module',
				pluxel: { lint: { logging: false } },
			}),
			'app.ts': `
import { BasePlugin, Plugin as Mark } from '@pluxel/core'
import { defineHostApplication, plugin } from '@pluxel/host'

@Mark()
export class Orders extends BasePlugin {
  init() {
    // oxlint-${'disable-next-line'} pluxel/plugin-no-process-exit
    process.exit(1)
  }
}

export default defineHostApplication(() => ({ plugins: [plugin(Orders)] }))
`,
		})
		await linkPublishedWorkspacePackages(fixture.path, ['core', 'host'])
		await expect(
			runPack({
				cwd: fixture.path,
				entry: './app.ts',
				minify: false,
				plugins: [pluxelApplication({ delivery, variant: 'headless' })],
			}),
		).rejects.toThrow(/pluxel\/plugin-no-process-exit/)
	},
)

it('reports logging violations by default and allows disabling logging rules in options', async () => {
	const source = `
import { defineHostApplication } from '@pluxel/host'
const logger = console
const error = new Error('logging fixture')
logger.error(error.message)
export default defineHostApplication(() => ({ plugins: [] }))
`
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'logging-application', type: 'module' }),
		'app.ts': source,
	})
	await linkPublishedWorkspacePackages(fixture.path, ['core', 'host'])
	await expect(
		runPack({
			cwd: fixture.path,
			entry: 'app.ts',
			minify: false,
			plugins: [pluxelApplication({ delivery: 'modules', variant: 'headless' })],
		}),
	).rejects.toThrow('[pluxel/log-no-rendered-error]')

	await runPack({
		cwd: fixture.path,
		entry: 'app.ts',
		minify: false,
		plugins: [
			pluxelApplication({
				delivery: 'modules',
				variant: 'headless',
				lint: { logging: false },
			}),
		],
	})
	expect(await readFile(join(fixture.path, 'dist/app.mjs'), 'utf8')).toContain('logging fixture')
})

it.each([
	['pglite', 'pglite', '@electric-sql/pglite', 'pg'],
	['nodePostgres', 'node-postgres', 'pg', '@electric-sql/pglite'],
])(
	'standalone traces only the native driver used by pg(%s())',
	async (driver, entry, selected, other) => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'pg-service-delivery', type: 'module' }),
			'app.ts': `import { defineHostApplication } from '@pluxel/host'
import { pg } from '@pluxel/services/pg'
import { ${driver} } from '@pluxel/services/pg/${entry}'
export default defineHostApplication(() => ({ services: [pg(${driver}())] }))`,
		})
		await linkPublishedWorkspacePackages(fixture.path, ['core', 'host', 'services'])
		// Replace the real 12 MB WASM PGlite / pg packages with lightweight stubs so nf3 exercises
		// the exact residual-driver isolation & fullTrace pipeline without copying megabytes of WASM.
		const servicesModules = join(fixture.path, 'node_modules/@pluxel/services/node_modules')
		await rm(join(servicesModules, '@electric-sql'), { recursive: true, force: true })
		await rm(join(servicesModules, 'pg'), { recursive: true, force: true })
		await mkdir(join(servicesModules, '@electric-sql/pglite'), { recursive: true })
		await writeFile(
			join(servicesModules, '@electric-sql/pglite/package.json'),
			JSON.stringify({
				name: '@electric-sql/pglite',
				version: '0.0.1',
				type: 'module',
				main: './index.js',
			}),
		)
		await writeFile(
			join(servicesModules, '@electric-sql/pglite/index.js'),
			'export class PGlite {}\n',
		)
		await mkdir(join(servicesModules, 'pg'), { recursive: true })
		await writeFile(
			join(servicesModules, 'pg/package.json'),
			JSON.stringify({ name: 'pg', version: '0.0.1', type: 'module', main: './index.js' }),
		)
		await writeFile(join(servicesModules, 'pg/index.js'), 'export class Pool {}\n')

		await runPack({
			cwd: fixture.path,
			entry: 'app.ts',
			minify: false,
			plugins: [pluxelApplication({ delivery: 'standalone', variant: 'headless' })],
		})
		const deployment = JSON.parse(
			await readFile(join(fixture.path, 'dist/pluxel-deployment.json'), 'utf8'),
		)
		expect(deployment.residualDependencies.packages).toContain(selected)
		expect(deployment.residualDependencies.packages).not.toContain(other)
	},
	60_000,
)

it('runs the selected SQLite driver from a relocated standalone deployment', async () => {
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({
			name: 'sqlite-delivery',
			type: 'module',
			exports: './notes.ts',
		}),
		'notes.ts': `import { BasePlugin, Plugin } from '@pluxel/core'
import { defineSqliteDatabase, Sqlite } from '@pluxel/services/sqlite'
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core'
export const notes = sqliteTable('notes', { id: integer().primaryKey() })
export const definition = defineSqliteDatabase({ schema: { notes } })
@Plugin()
export class Notes extends BasePlugin {
  async init() {
    const handle = await this.ctx.service(Sqlite).use(definition)
    const [row] = await handle.run(db => db.insert(notes).values({}).returning())
    console.log('SQLITE_ROW=' + row.id)
  }
}`,
		'app.ts': `import { plugin, defineHostApplication } from '@pluxel/host'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { Notes } from './notes'
export default defineHostApplication(() => ({
  services: [sqlite(libsql({ directory: './data' }))],
  plugins: [plugin(Notes, { autoStart: true })],
}))`,
		'drizzle/0000_notes.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY)',
		'drizzle/pluxel-migrations.json': JSON.stringify({ lineage: 'main' }),
		'drizzle/meta/_journal.json': JSON.stringify({
			dialect: 'sqlite',
			entries: [{ idx: 0, tag: '0000_notes', when: 1, breakpoints: true }],
		}),
	})
	await linkPublishedWorkspacePackages(fixture.path, ['core', 'host', 'services'])
	await symlink(
		fileURLToPath(new URL('../../services/node_modules/drizzle-orm', import.meta.url)),
		join(fixture.path, 'node_modules/drizzle-orm'),
		'dir',
	)
	await runPack({
		cwd: fixture.path,
		entry: 'app.ts',
		minify: false,
		plugins: [pluxelApplication({ delivery: 'standalone', variant: 'headless' })],
	})
	await using destination = await createDiskFixture({})
	await rename(join(fixture.path, 'dist'), join(destination.path, 'release'))
	const release = join(destination.path, 'release')
	const deployment = JSON.parse(await readFile(join(release, 'pluxel-deployment.json'), 'utf8'))
	expect(deployment.residualDependencies.packages).toContain('libsql')
	expect(deployment.residualDependencies.packages).not.toContain('pg')
	expect(deployment.residualDependencies.packages).not.toContain('@electric-sql/pglite')
	const run = promisify(execFile)
	for (const expected of [1, 2]) {
		const { stdout } = await run(
			process.execPath,
			['--input-type=module', '-e', "const app = await import('./app.mjs'); await app.stop()"],
			{ cwd: release },
		)
		expect(stdout).toContain(`SQLITE_ROW=${expected}`)
	}
}, 60_000)

it('freezes a Host-only application without evaluating its async factory and runs fresh configuration outside the workspace', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-host-application-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host'])
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'host-only', type: 'module' }),
		)
		await writeFile(
			join(root, 'app.ts'),
			`
import { defineHostApplication, defineHostService } from '@pluxel/host';
import { installRootService } from '@pluxel/core/host';
export class Selected { constructor(readonly value: string) {} }
export default defineHostApplication(async ({env}) => {
  if (env.APPLICATION_STAGE !== 'run') throw new Error('FACTORY_EXECUTED_DURING_BUILD');
  return { plugins: [], services: [defineHostService({name:'Selected',provides:[installRootService(Selected,{create:()=>new Selected(env.APPLICATION_VALUE ?? '')})],prepare({effects}) { process.stdout.write('SERVICE_READY:'+env.APPLICATION_VALUE+'\\n'); effects.defer(()=>{process.stdout.write('SERVICE_CLOSED\\n')}) }})] };
});`,
		)
		await runPack({
			cwd: root,
			entry: 'app.ts',
			minify: false,
			plugins: [pluxelApplication({ delivery: 'standalone', variant: 'headless' })],
		})
		const bundled = await readFile(join(root, 'dist/app.mjs'), 'utf8')
		expect(bundled).not.toMatch(
			/@pluxel\/runtime|NodeElysiaApplicationCarrier|PGlite|createPostgresDatabaseAdapter/,
		)
		await rm(join(root, 'node_modules'), { recursive: true })
		const child = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
const application = await import(${JSON.stringify(pathToFileURL(join(root, 'dist/app.mjs')).href)});
if ('fetch' in application || 'address' in application) throw new Error('UNSELECTED_HTTP');
await application.stop();`,
			],
			{
				env: { ...process.env, APPLICATION_STAGE: 'run', APPLICATION_VALUE: 'fresh' },
				timeout: 10000,
			},
		)
		expect(child.stdout).toContain('SERVICE_READY:fresh')
		expect(child.stdout).toContain('SERVICE_CLOSED')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60000)

it('rejects reserved standalone exports through direct, alias and barrel exports before application startup', async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-reserved-application-'))
	try {
		await linkPublishedWorkspacePackages(root, ['core', 'host'])
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'reserved-application', type: 'module' }),
		)
		await writeFile(
			join(root, 'exports.ts'),
			"export const startValue = 'application-start'; export const stopValue = 'application-stop';",
		)
		await writeFile(join(root, 'barrel.ts'), "export { stopValue as stop } from './exports';")
		await writeFile(
			join(root, 'app.ts'),
			`
import { defineHostApplication } from '@pluxel/host';
export const host = 'application-host';
const applicationContext = 'application-context';
export { applicationContext as ctx };
export { startValue as start } from './exports';
export * from './barrel';
export default defineHostApplication(() => {
 process.stdout.write('FACTORY_EXECUTED\\n');
 return {
  plugins: [],
  prepare() { process.stdout.write('PREPARE_EXECUTED\\n'); },
  launch() { process.stdout.write('LAUNCH_EXECUTED\\n'); },
 };
});`,
		)
		const stdoutChunks: string[] = []
		const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
			stdoutChunks.push(String(chunk))
			return true
		}) as typeof process.stdout.write)
		try {
			await runPack({
				cwd: root,
				entry: 'app.ts',
				minify: false,
				plugins: [pluxelApplication({ delivery: 'standalone', variant: 'headless' })],
			})
		} finally {
			stdoutSpy.mockRestore()
		}
		expect(stdoutChunks.join('')).not.toMatch(/FACTORY_EXECUTED|PREPARE_EXECUTED|LAUNCH_EXECUTED/)
		await rm(join(root, 'node_modules'), { recursive: true })
		// Missing deployment metadata also proves the namespace check precedes artifact IO.
		await rm(join(root, 'dist/pluxel-deployment.json'))
		const child = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
import assert from 'node:assert/strict';
await assert.rejects(import(${JSON.stringify(pathToFileURL(join(root, 'dist/app.mjs')).href)}), {
 name: 'TypeError',
 message: '[pluxel:application] standalone application exports reserved entry names: host, ctx, start, stop',
});
console.log('RESERVED_EXPORTS_REJECTED');`,
			],
			{ timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
		)
		expect(child.stdout.trim()).toBe('RESERVED_EXPORTS_REJECTED')
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 60000)

it('delivers an application-owned fetch export and preserves handler/listener startup failures alongside Host cleanup errors', async () => {
	const temporary = await mkdtemp(join(tmpdir(), 'pluxel-fetch-application-'))
	const root = join(temporary, 'source')
	const deployed = join(temporary, 'delivery')
	const blocker = createServer()
	try {
		await new Promise<void>((resolve, reject) => {
			blocker.once('error', reject)
			blocker.listen(0, '127.0.0.1', resolve)
		})
		const blocked = blocker.address()
		if (!blocked || typeof blocked === 'string') throw new Error('probe listener did not bind')
		await linkPublishedWorkspacePackages(root, ['core', 'host', 'services'])
		await symlink(
			fileURLToPath(new URL('../../services/node_modules/elysia/', import.meta.url)),
			join(root, 'node_modules/elysia'),
			'dir',
		)
		await writeFile(
			join(root, 'package.json'),
			JSON.stringify({ name: 'fetch-application', type: 'module' }),
		)
		await writeFile(
			join(root, 'app.ts'),
			`
import { BasePlugin, Plugin } from '@pluxel/core';
import { plugin, defineHostApplication } from '@pluxel/host';
import { resolveHostEnv } from '@pluxel/host/environment';
import { ElysiaApp, elysia, createElysiaHandler } from '@pluxel/services/elysia';
import { listenElysia } from '@pluxel/services/elysia/node';
import { t } from 'elysia';
@Plugin()
class Echo extends BasePlugin {
 protected init() {
  if (process.env.MODE === 'missing-service') return;
  const router = this.ctx.service(ElysiaApp);
  if (!router) throw new Error('Elysia service is not installed');
  router.get('/echo', {query:t.Object({message:t.String()})}, ({query}) => query.message);
 }
}
let handler: ReturnType<typeof createElysiaHandler> | undefined;
export function fetch(request: Request): Promise<Response> {
 if (!handler) throw new Error('Application has not launched');
 return handler(request);
}
export const endpointName = 'echo';
export default defineHostApplication(startup => {
 const mode = startup.env.MODE ?? 'fetch';
 return {
  plugins: [plugin(Echo, {autoStart:true})],
  services: mode === 'missing-service' ? [] : [elysia()],
  prepare({host}) {
   if (mode !== 'fetch') {
    host.ctx.effects.defer(() => { throw new Error('STANDALONE_CLEANUP_PROBE') }, { phase: 'shutdown' });
   }
  },
  async launch({host}) {
   if (mode === 'eaddrinuse') {
    const env = resolveHostEnv(startup.env);
    await listenElysia(host, { hostname: env.hostBind, port: env.hostPort });
    return;
   }
   handler = createElysiaHandler(host);
  },
 };
});`,
		)
		await runPack({
			cwd: root,
			entry: 'app.ts',
			minify: false,
			plugins: [pluxelApplication({ delivery: 'standalone', variant: 'headless' })],
		})
		await rename(join(root, 'dist'), deployed)
		await rm(root, { recursive: true })
		const entryUrl = JSON.stringify(pathToFileURL(join(deployed, 'app.mjs')).href)
		const run = promisify(execFile)
		const [fetchResult, missingResult, eaddrinuseResult] = await Promise.all([
			run(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`
import assert from 'node:assert/strict';
const application=await import(${entryUrl});
try {
 assert.equal(application.endpointName,'echo');
 assert.equal('address' in application,false);
 const response=await application.fetch(new Request('http://application.test/echo?message=APPLICATION_FETCH_OK'));
 assert.equal(response.status,200);
 assert.equal(await response.text(),'APPLICATION_FETCH_OK');
 const invalid=await application.fetch(new Request('http://application.test/echo'));
 assert.equal(invalid.status,422);
 await invalid.text();
} finally { await application.stop(); }
assert.equal((await application.fetch(new Request('http://application.test/echo?message=closed'))).status,503);
console.log('APPLICATION_FETCH_CLOSED');`,
				],
				{
					cwd: deployed,
					env: { ...process.env, MODE: 'fetch' },
					timeout: 15000,
					maxBuffer: 4 * 1024 * 1024,
				},
			),
			run(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`
import assert from 'node:assert/strict';
const errors=error=>error instanceof AggregateError?error.errors.flatMap(errors):[error];
await assert.rejects(import(${entryUrl}),error=>{
 assert(error instanceof AggregateError,error.stack);
 assert.equal(error.cause,error.errors[0]);
 const missing=errors(error).find(error=>error.code==='context_service_missing');
 assert(missing);
 assert.equal(missing.name,'ContextServiceMissingError');
 assert(errors(error).some(error=>error.message==='STANDALONE_CLEANUP_PROBE'));
 return true;
});
console.log('STANDALONE_MISSING_SERVICE_OK');`,
				],
				{
					cwd: deployed,
					env: { ...process.env, MODE: 'missing-service' },
					timeout: 15000,
					maxBuffer: 4 * 1024 * 1024,
				},
			),
			run(
				process.execPath,
				[
					'--input-type=module',
					'-e',
					`
import assert from 'node:assert/strict';
const errors=error=>error instanceof AggregateError?error.errors.flatMap(errors):[error];
await assert.rejects(import(${entryUrl}),error=>{
 assert(error instanceof AggregateError,error.stack);
 assert.equal(error.cause,error.errors[0]);
 assert(errors(error).some(error=>error.code==='EADDRINUSE'));
 assert(errors(error).some(error=>error.message==='STANDALONE_CLEANUP_PROBE'));
 return true;
});
console.log('STANDALONE_EADDRINUSE_OK');`,
				],
				{
					cwd: deployed,
					env: {
						...process.env,
						MODE: 'eaddrinuse',
						PLUXEL_HOST_BIND: '127.0.0.1',
						PLUXEL_HOST_PORT: String(blocked.port),
					},
					timeout: 15000,
					maxBuffer: 4 * 1024 * 1024,
				},
			),
		])
		expect(fetchResult.stdout).toContain('APPLICATION_FETCH_CLOSED')
		expect(missingResult.stdout).toContain('STANDALONE_MISSING_SERVICE_OK')
		expect(eaddrinuseResult.stdout).toContain('STANDALONE_EADDRINUSE_OK')
	} finally {
		await new Promise<void>((resolve, reject) =>
			blocker.close((error) => (error ? reject(error) : resolve())),
		)
		await rm(temporary, { recursive: true, force: true })
	}
}, 60000)

it.each(['modules', 'standalone'] as const)(
	'finalizes pluxel-distribution.json in build:done after copy and user build:done hooks in %s delivery',
	async (delivery) => {
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({ name: 'copy-distribution-app', type: 'module' }),
			'web/dist/index.html': '<!doctype html><title>App</title>\n',
			'app.ts': `
import { defineHostApplication } from '@pluxel/host'
export default defineHostApplication(() => ({ plugins: [] }))
`,
		})
		await linkPublishedWorkspacePackages(fixture.path, ['core', 'host'])
		await runPack({
			cwd: fixture.path,
			entry: 'app.ts',
			minify: false,
			copy: [{ from: './web/dist', to: 'dist', rename: 'public' }],
			hooks: {
				async 'build:done'({ options }) {
					await writeFile(join(options.outDir, 'user-hook.txt'), 'generated-in-build-done\n')
				},
			},
			plugins: [pluxelApplication({ delivery, variant: 'headless' })],
		})
		const report = await inspectDistribution(join(fixture.path, 'dist'))
		expect(report.ok).toBe(true)
		const manifest = JSON.parse(
			await readFile(join(fixture.path, 'dist/pluxel-distribution.json'), 'utf8'),
		) as { entries: Array<{ path: string }> }
		const paths = manifest.entries.map((item) => item.path)
		expect(paths).toContain('public/index.html')
		expect(paths).toContain('user-hook.txt')
	},
	60_000,
)
