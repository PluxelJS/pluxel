import type { PgDatabase } from 'drizzle-orm/pg-core'
import type { PgQueryResultHKT } from 'drizzle-orm/pg-core/session'

declare const pgDriverBrand: unique symbol

/** Opaque PostgreSQL driver handle created by `nodePostgres()` or `pglite()`. */
export interface PgDriver {
	readonly [pgDriverBrand]: true
}

/** @internal Open the Host's shared PostgreSQL connection and report asynchronous pool errors. */
export type PgDriverOpener = (onError: (error: Error) => void) => Promise<DatabaseAdapter>

export type DatabaseAdapter = {
	driver: 'pglite' | 'node-postgres'
	db: PgDatabase<PgQueryResultHKT, Record<never, never>>
	withSchema<Schema extends Record<string, unknown>>(
		schema: Schema,
	): PgDatabase<PgQueryResultHKT, Schema>
	concurrency: number
	close(): Promise<void>
}

const openers = new WeakMap<PgDriver, PgDriverOpener>()

/** @internal Wrap a driver opener in an opaque PgDriver token. */
export function createPgDriver(open: PgDriverOpener): PgDriver {
	const driver = Object.freeze({}) as PgDriver
	openers.set(driver, open)
	return driver
}

/** @internal Extract the opener from an opaque PgDriver token. */
export function readPgDriver(driver: unknown): PgDriverOpener {
	const open =
		driver !== null && typeof driver === 'object' ? openers.get(driver as PgDriver) : undefined
	if (!open)
		throw new TypeError('[pluxel/pg] pg() requires a driver from nodePostgres() or pglite()')
	return open
}
