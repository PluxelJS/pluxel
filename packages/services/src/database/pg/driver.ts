import type { PgDatabase } from 'drizzle-orm/pg-core'
import type { PgQueryResultHKT } from 'drizzle-orm/pg-core/session'

/** Open the Host's shared PostgreSQL connection and report asynchronous pool errors. */
export type PgDriver = (onError: (error: Error) => void) => Promise<DatabaseAdapter>

export type DatabaseAdapter = {
	driver: 'pglite' | 'node-postgres'
	db: PgDatabase<PgQueryResultHKT, Record<never, never>>
	withSchema<Schema extends Record<string, unknown>>(
		schema: Schema,
	): PgDatabase<PgQueryResultHKT, Schema>
	concurrency: number
	close(): Promise<void>
}
