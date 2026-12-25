import type { DatabaseArtifact } from '../artifact'
import type { Sqlite } from '../../sqlite'
import type { DriverDatabase } from './handle'

declare const sqliteDriverBrand: unique symbol

/** Opaque SQLite driver handle created by `libsql()` or `d1()`. */
export interface SqliteDriver {
	readonly [sqliteDriverBrand]: true
}

/** @internal Open a database for one plugin owner and its migration history. */
export type SqliteDriverOpener = <Schema extends Record<string, unknown>>(
	ownerId: string,
	definition: Sqlite.Definition<Schema>,
	artifact: DatabaseArtifact,
) => Promise<{
	db: DriverDatabase<Schema>
	supportsInteractiveTransactions: boolean
	close?(): void | Promise<void>
}>

const openers = new WeakMap<SqliteDriver, SqliteDriverOpener>()

/** @internal Wrap a driver opener in an opaque SqliteDriver token. */
export function createSqliteDriver(open: SqliteDriverOpener): SqliteDriver {
	const driver = Object.freeze({}) as SqliteDriver
	openers.set(driver, open)
	return driver
}

/** @internal Extract the opener from an opaque SqliteDriver token. */
export function readSqliteDriver(driver: unknown): SqliteDriverOpener {
	const open =
		driver !== null && typeof driver === 'object' ? openers.get(driver as SqliteDriver) : undefined
	if (!open) throw new TypeError('[pluxel/sqlite] sqlite() requires a driver from libsql() or d1()')
	return open
}
