import { createHash } from 'node:crypto'
import { BasePlugin, Plugin } from '@pluxel/core'
import { createHost } from '@pluxel/host'
import { Pg, definePgDatabase, pg, type PgDriver } from '@pluxel/services/pg'
import { nodePostgres } from '@pluxel/services/pg/node-postgres'
import { pglite } from '@pluxel/services/pg/pglite'
import { Sqlite, defineSqliteDatabase, sqlite } from '@pluxel/services/sqlite'
import { d1 } from '@pluxel/services/sqlite/d1'
import { createTestHost } from '@pluxel/test'
import { pgTable, text } from 'drizzle-orm/pg-core'
import { expect, expectTypeOf, it } from 'vitest'
import type { DatabaseArtifact } from '../src/database/artifact'

const items = pgTable('items', { id: text('id').primaryKey() })
const statements = ['CREATE TABLE items (id text PRIMARY KEY)']
const artifact: DatabaseArtifact = {
	evolution: 'migrations',
	lineage: 'host',
	migrations: [
		{
			folderMillis: 1000,
			bps: true,
			sql: statements,
			hash: createHash('sha256').update(statements.join('--> statement-breakpoint')).digest('hex'),
		},
	],
}
const definition = Reflect.apply(definePgDatabase, undefined, [
	{ schema: { items } },
	artifact,
]) as Pg.Definition<{ items: typeof items }>

let pgService!: Pg
@Plugin()
class DeferredOwner extends BasePlugin {
	override init() {
		pgService = this.ctx.service(Pg)
	}

	get sqlite() {
		return this.ctx.service(Sqlite)
	}
}

it('rejects installing both drivers for Pg', async () => {
	expectTypeOf(pglite).returns.toEqualTypeOf<PgDriver>()
	expectTypeOf(nodePostgres).returns.toEqualTypeOf<PgDriver>()
	expectTypeOf(d1).returns.not.toMatchTypeOf<PgDriver>()
	expectTypeOf(pglite).returns.not.toMatchTypeOf<Parameters<typeof sqlite>[0]>()
	await expect(createHost({ services: [pg(pglite()), pg(nodePostgres())] })).rejects.toMatchObject({
		code: 'duplicate_service',
	})
})

it('requires a Drizzle release before either service opens a database', async () => {
	await using host = await createTestHost({ services: [pg(pglite()), sqlite(d1({}))] })
	const owner = await host.start(DeferredOwner.nodeAddress())
	// Plain evaluation is how Drizzle Kit discovers tables before generating the release.
	await expect(
		pgService.use(Reflect.apply(definePgDatabase, undefined, [{ schema: {} }])),
	).rejects.toThrow('compiled postgresql')
	await expect(
		owner.sqlite.use(Reflect.apply(defineSqliteDatabase, undefined, [{ schema: {} }])),
	).rejects.toThrow('compiled sqlite')
	// @ts-expect-error PostgreSQL and SQLite definitions belong to different services.
	await expect(owner.sqlite.use(definition)).rejects.toThrow('compiled sqlite')
})
