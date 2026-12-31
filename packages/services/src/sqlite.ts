import type { SERVICE_ACCESS } from '@pluxel/core'
import { defineHostService, installScopeService, type HostService } from '@pluxel/host/application'
import {
	freezeDatabaseDefinition,
	databaseSchema,
	type DatabaseEvolutionMode,
} from './database/artifact'
import { bindDatabaseOwner, runDatabaseOperation } from './database/owner'
import { readSqliteDriver, type SqliteDriver } from './database/sqlite/driver'
import type { SqliteDatabaseHandle } from './database/sqlite/handle'

export type { SqliteDriver } from './database/sqlite/driver'

export declare namespace Sqlite {
	export interface Definition<Schema extends Record<string, unknown> = Record<string, unknown>> {
		readonly dialect: 'sqlite'
		readonly schema: Schema
		readonly evolution: Evolution
	}

	export type Handle<Db extends Definition = Definition> = SqliteDatabaseHandle<Db>
	export type Evolution = DatabaseEvolutionMode
}

export function defineSqliteDatabase<const Schema extends Record<string, unknown>>(input: {
	schema: Schema
	evolution?: Sqlite.Evolution
}): Sqlite.Definition<Schema> {
	const definition = databaseSchema('sqlite', input)
	return freezeDatabaseDefinition(definition, arguments[1])
}

/** SQLite access scoped to the calling plugin. The Host installs the driver. */
export interface Sqlite {
	readonly [SERVICE_ACCESS]?: 'owner'
}

/** SQLite access scoped to the calling plugin. The Host installs the driver. */
export abstract class Sqlite {
	static readonly access = 'owner' as const

	abstract use<Definition extends Sqlite.Definition>(
		definition: Definition,
	): Promise<Sqlite.Handle<Definition>>
}

/** Install the owner-scoped Sqlite service with the selected driver. */
export function sqlite(driver: SqliteDriver): HostService {
	const open = readSqliteDriver(driver)
	const scope = installScopeService(Sqlite, {
		create(owner) {
			const acquire = bindDatabaseOwner(owner, 'sqlite')
			return Object.freeze({
				use<Definition extends Sqlite.Definition>(
					definition: Definition,
				): Promise<Sqlite.Handle<Definition>> {
					return acquire(definition, async (ownerId, artifact) => {
						const { db, close, supportsInteractiveTransactions } = await open<Definition['schema']>(
							ownerId,
							definition,
							artifact,
						)
						if (close) owner.effects.defer(close, { tag: 'Sqlite' })
						return Object.freeze({
							supportsInteractiveTransactions,
							run<Result>(callback: (client: typeof db) => Result | PromiseLike<Result>) {
								return runDatabaseOperation(owner, () => callback(db))
							},
						})
					})
				},
			})
		},
	})
	return defineHostService({ name: 'Sqlite', provides: [scope] })
}
