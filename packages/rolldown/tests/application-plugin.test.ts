import { mkdtemp, mkdir, writeFile, readFile, rename, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { build, type UserConfig } from 'vite-plus/pack'
import { pluxelApplication, type PluxelLintGroups } from '@pluxel/rolldown'
import { createDiskFixture } from '@pluxel/test/fixtures'

describe('tsdown application plugin', () => {
	it('preserves ordinary plugin order and native output preferences while installing the freezer once', async () => {
		const before = { name: 'external-before' }
		const after = { name: 'external-after' }
		const plugin = pluxelApplication({ variant: 'headless' })
		const config: UserConfig = {
			entry: './app.ts',
			outDir: 'release',
			minify: false,
			sourcemap: 'hidden',
			clean: false,
			plugins: [before, Promise.resolve([plugin]), after],
			outputOptions: { sourcemapExcludeSources: true },
		}
		const result = (await plugin.tsdownConfig!(config, {})) as UserConfig
		expect(result).toMatchObject({
			minify: false,
			sourcemap: 'hidden',
			clean: false,
			outputOptions: { sourcemapExcludeSources: true },
		})
		expect(result.outDir).toMatch(/release$/)
		const plugins = (await config.plugins) as unknown[]
		expect(plugins[0]).toBe(before)
		expect(plugins.at(-1)).toBe(after)
		expect(plugins).not.toContain(plugin)
		const generated = plugins[1] as Array<{ name: string } | undefined>
		expect(
			generated.filter((entry) => entry?.name === 'pluxel:static-application-entry'),
		).toHaveLength(1)
	})

	it('rejects ambiguous application entries before running build hooks', async () => {
		expect(() => Reflect.apply(pluxelApplication, undefined, [{ launcher: 'node' }])).toThrow(
			'unsupported launcher',
		)
		const plugin = pluxelApplication()
		await expect(plugin.tsdownConfig!({ entry: ['one.ts', 'two.ts'] }, {})).rejects.toThrow(
			'exactly one application module',
		)
		await expect(
			plugin.tsdownConfig!({ entry: './app.ts', platform: 'browser' }, {}),
		).rejects.toThrow('node platform')
		await expect(plugin.tsdownConfig!({ entry: './app.ts', format: 'cjs' }, {})).rejects.toThrow(
			'esm format',
		)
	})

	it('rejects a separate database driver selection at build time', () => {
		expect(() =>
			Reflect.apply(pluxelApplication, undefined, [{ managedDatabaseDrivers: [] }]),
		).toThrow('unsupported managedDatabaseDrivers')
	})

	it.each([{ correctness: false }, { unknown: false }])(
		'rejects invalid lint groups in the tsdown plugin options',
		(lint) => {
			expect(() => Reflect.apply(pluxelApplication, undefined, [{ lint }])).toThrow(
				/correctness|unknown lint group/,
			)
		},
	)
})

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
		await linkHostRuntime(fixture.path)
		await expect(
			build({
				cwd: fixture.path,
				entry: './app.ts',
				config: false,
				plugins: [pluxelApplication({ delivery, variant: 'headless' })],
			}),
		).rejects.toThrow(/pluxel\/plugin-no-process-exit/)
	},
)

it.each([
	['log-no-rendered-error', 'logger.error(error.message)'],
	['log-canonical-error-prop', "logger.error('failed', { failure: error })"],
	['no-direct-logtape-get-logger', "import { getLogger } from '@logtape/logtape'; void getLogger"],
])('reports %s during application compilation by default', async (rule, violation) => {
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'logging-application', type: 'module' }),
		'app.ts': loggingApplicationSource(violation),
	})
	await linkHostRuntime(fixture.path)
	await expect(
		build({
			cwd: fixture.path,
			config: false,
			entry: 'app.ts',
			plugins: [pluxelApplication({ delivery: 'modules', variant: 'headless' })],
		}),
	).rejects.toThrow(`[pluxel/${rule}]`)
})

it.each(['option', 'manifest'] as const)(
	'allows an application to disable logging rules in its %s',
	async (source) => {
		const lint: PluxelLintGroups = { logging: false }
		await using fixture = await createDiskFixture({
			'package.json': JSON.stringify({
				name: 'logging-application',
				type: 'module',
				...(source === 'manifest' && { pluxel: { lint } }),
			}),
			'app.ts': loggingApplicationSource('logger.error(error.message)'),
		})
		await linkHostRuntime(fixture.path)
		const { bundles } = await build({
			cwd: fixture.path,
			config: false,
			entry: 'app.ts',
			plugins: [
				pluxelApplication({
					delivery: 'modules',
					variant: 'headless',
					lint: source === 'option' ? lint : undefined,
				}),
			],
		})
		await Promise.all(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		expect(await readFile(join(fixture.path, 'dist/app.mjs'), 'utf8')).toContain('logging fixture')
	},
)

function loggingApplicationSource(statement: string) {
	return `
import { defineHostApplication } from '@pluxel/host'
const logger = console
const error = new Error('logging fixture')
${statement}
export default defineHostApplication(() => ({ plugins: [] }))
`
}

async function linkHostRuntime(root: string) {
	const scope = join(root, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	for (const name of ['core', 'host']) {
		await symlink(
			fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
			join(scope, name),
			'dir',
		)
	}
}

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
			'build.mjs': `import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))}
import { pluxelApplication } from '@pluxel/rolldown'
await build({ entry: 'app.ts', plugins: [pluxelApplication({ variant: 'headless' })], config: false })`,
		})
		const scope = join(fixture.path, 'node_modules/@pluxel')
		await mkdir(scope, { recursive: true })
		for (const name of ['core', 'host', 'services', 'rolldown']) {
			await symlink(
				fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
				join(scope, name),
				'dir',
			)
		}
		await promisify(execFile)(process.execPath, ['build.mjs'], { cwd: fixture.path })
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
  plugins: [plugin(Notes, {  autoStart: true })],
}))`,
		'drizzle/0000_notes.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY)',
		'drizzle/pluxel-migrations.json': JSON.stringify({ lineage: 'main' }),
		'drizzle/meta/_journal.json': JSON.stringify({
			dialect: 'sqlite',
			entries: [{ idx: 0, tag: '0000_notes', when: 1, breakpoints: true }],
		}),
		'build.mjs': `import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))}
import { pluxelApplication } from '@pluxel/rolldown'
await build({entry:'app.ts', plugins:[pluxelApplication({variant:'headless'})], config:false})`,
	})
	const modules = join(fixture.path, 'node_modules')
	await mkdir(join(modules, '@pluxel'), { recursive: true })
	for (const name of ['core', 'host', 'services', 'rolldown']) {
		await symlink(
			fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
			join(modules, '@pluxel', name),
			'dir',
		)
	}
	await symlink(
		fileURLToPath(new URL('../../services/node_modules/drizzle-orm', import.meta.url)),
		join(modules, 'drizzle-orm'),
		'dir',
	)
	const run = promisify(execFile)
	await run(process.execPath, ['build.mjs'], { cwd: fixture.path })
	await using destination = await createDiskFixture({})
	await rename(join(fixture.path, 'dist'), join(destination.path, 'release'))
	const release = join(destination.path, 'release')
	const deployment = JSON.parse(await readFile(join(release, 'pluxel-deployment.json'), 'utf8'))
	expect(deployment.residualDependencies.packages).toContain('libsql')
	expect(deployment.residualDependencies.packages).not.toContain('pg')
	expect(deployment.residualDependencies.packages).not.toContain('@electric-sql/pglite')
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
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host'])
			await symlink(
				fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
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
		const script = join(root, 'build.mts')
		await writeFile(
			script,
			`
import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))};
import { pluxelApplication } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
await build({cwd:${JSON.stringify(root)},entry:'app.ts',minify:false,plugins:[pluxelApplication({variant:'headless'})],config:false});`,
		)
		await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), script], {
			timeout: 30000,
			maxBuffer: 4 * 1024 * 1024,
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
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host'])
			await symlink(
				fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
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
		const script = join(root, 'build.mts')
		await writeFile(
			script,
			`
import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))};
import { pluxelApplication } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
await build({cwd:${JSON.stringify(root)},entry:'app.ts',plugins:[pluxelApplication({variant:'headless'})],config:false});`,
		)
		const built = await promisify(execFile)(
			process.execPath,
			['--import', import.meta.resolve('tsx'), script],
			{ timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
		)
		expect(built.stdout).not.toMatch(/FACTORY_EXECUTED|PREPARE_EXECUTED|LAUNCH_EXECUTED/)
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

it('delivers an application-owned fetch export after launch without opening a listener', async () => {
	const temporary = await mkdtemp(join(tmpdir(), 'pluxel-fetch-application-'))
	const root = join(temporary, 'source')
	const deployed = join(temporary, 'delivery')
	try {
		await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
		for (const name of ['core', 'host', 'services'])
			await symlink(
				fileURLToPath(new URL(`../../${name}/`, import.meta.url)),
				join(root, 'node_modules/@pluxel', name),
				'dir',
			)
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
import { ElysiaApp, elysia, createElysiaHandler } from '@pluxel/services/elysia';
import { t } from 'elysia';
@Plugin()
class Echo extends BasePlugin {
 protected init() {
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
export default defineHostApplication(() => ({
 plugins:[plugin(Echo, {autoStart:true})], services:[elysia()],
 launch({host}) { handler=createElysiaHandler(host); }
}));`,
		)
		const script = join(root, 'build.mts')
		await writeFile(
			script,
			`
import { build } from ${JSON.stringify(import.meta.resolve('vite-plus/pack'))};
import { pluxelApplication } from ${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)};
await build({cwd:${JSON.stringify(root)},entry:'app.ts',plugins:[pluxelApplication({variant:'headless'})],config:false});`,
		)
		await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), script], {
			timeout: 30000,
			maxBuffer: 4 * 1024 * 1024,
		})
		await rename(join(root, 'dist'), deployed)
		await rm(root, { recursive: true })
		const child = await promisify(execFile)(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`
import assert from 'node:assert/strict';
const application=await import(${JSON.stringify(pathToFileURL(join(deployed, 'app.mjs')).href)});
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
			{ cwd: deployed, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
		)
		expect(child.stdout).toContain('APPLICATION_FETCH_CLOSED')
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}, 60000)
