import { createHash } from 'node:crypto'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { createServer, type RunnableDevEnvironment } from 'vite'
import { HOST_VITE_ENVIRONMENT } from '@pluxel/host-vite/internal'
import { expect, it } from 'vitest'
import { vitePreset } from '@pluxel/services/vite'

it('loads checked database migration facts through the official Vite preset', async () => {
	const sql = 'CREATE TABLE items (id text PRIMARY KEY);'
	const checksum = createHash('sha256').update(sql).digest('hex')
	const source = `import { definePgDatabase } from '@pluxel/services/pg'
export const database = definePgDatabase({ schema: {} })`
	await using fixture = await createDiskFixture({
		'package.json': JSON.stringify({ name: 'database-source-fixture', type: 'module' }),
		'app.ts':
			"import { defineHostApplication } from '@pluxel/host'; export default defineHostApplication(() => ({ plugins: [] }))",
		'database.ts': source,
		'drizzle/0000_initial.sql': sql,
		'drizzle/pluxel-migrations.json': JSON.stringify({ lineage: 'fixture' }),
		'drizzle/meta/_journal.json': JSON.stringify({
			dialect: 'postgresql',
			entries: [{ idx: 0, tag: '0000_initial', when: 1, breakpoints: true }],
		}),
		'node_modules/@pluxel/services/package.json': JSON.stringify({
			name: '@pluxel/services',
			version: '1.0.0',
			type: 'module',
			exports: { './pg': './pg.js' },
		}),
		'node_modules/@pluxel/services/pg.js':
			'export const definePgDatabase = (_input, artifact) => artifact',
	})
	const server = await createServer({
		root: fixture.path,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true },
		appType: 'custom',
		plugins: vitePreset({ entry: 'app.ts' }),
	})
	try {
		const environment = server.environments[HOST_VITE_ENVIRONMENT] as RunnableDevEnvironment
		// The semantic collector snapshots its input for control declaration emit.
		const transforms = environment.plugins.map((plugin) => plugin.name)
		expect(transforms).toContain('pluxel:semantics')
		expect(transforms.indexOf('pluxel:database-migrations')).toBeGreaterThan(
			transforms.indexOf('pluxel:semantics'),
		)
		const sourceFile = `${fixture.path}/database.ts`
		const loaded = await environment.runner.import<{ database: unknown }>(sourceFile)
		const map = environment.runner.evaluatedModules.getModuleSourceMapById(sourceFile)
		const index = map?.resolvedSources.indexOf(sourceFile)
		expect(map?.map.sourcesContent?.[index ?? -1]).toBe(source)
		const standardSsr = await server.ssrLoadModule(`${fixture.path}/database.ts`)
		expect(standardSsr.database).toBeUndefined()
		expect(loaded.database).toEqual({
			evolution: 'migrations',
			lineage: 'fixture',
			migrations: [{ folderMillis: 1, hash: checksum, bps: true, sql: [sql] }],
		})
	} finally {
		await server.close()
	}
})
