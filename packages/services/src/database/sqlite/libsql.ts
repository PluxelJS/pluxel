import { resolve } from 'node:path'
import type { SqliteDriver } from '../../sqlite'
import { createSqliteDriver } from './driver'

export interface LibsqlOptions {
	readonly directory: string
}

/** Open a local SQLite file for each plugin owner and migration lineage on first use. */
export function libsql(options: LibsqlOptions): SqliteDriver {
	if (
		typeof options?.directory !== 'string' ||
		!options.directory.trim() ||
		/^[a-z][a-z0-9+.-]*:\/\//i.test(options.directory)
	) {
		throw new TypeError('[pluxel/sqlite] libsql requires a local directory path')
	}
	const directory = resolve(options.directory)
	return createSqliteDriver(async (ownerId, definition, artifact) => {
		const { openLocalDatabase } = await import('./libsql-client')
		return openLocalDatabase(directory, ownerId, definition.schema, artifact)
	})
}
