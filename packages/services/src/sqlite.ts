import { defineHostService, installScopeService, type HostService } from '@pluxel/host/application'
import {
	freezeDatabaseDefinition,
	databaseSchema,
	type DatabaseArtifact,
	type DatabaseEvolutionMode,
} from './database/artifact'
import { bindDatabaseOwner, runDatabaseOperation } from './database/owner'
import type { DriverDatabase, SqliteDatabaseHandle } from './database/sqlite/handle'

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
export abstract class Sqlite {
	static readonly access = 'owner' as const

	abstract use<Definition extends Sqlite.Definition>(
		definition: Definition,
	): Promise<Sqlite.Handle<Definition>>
}

/** Open a database for one plugin owner and its migration history. */
export type SqliteDriver = <Schema extends Record<string, unknown>>(
	ownerId: string,
	definition: Sqlite.Definition<Schema>,
	artifact: DatabaseArtifact,
) => Promise<{
	db: DriverDatabase<Schema>
	supportsInteractiveTransactions: boolean
	close?(): void | Promise<void>
}>

/** Install the owner-scoped Sqlite service with the selected driver. */
export function sqlite(open: SqliteDriver): HostService {
	if (typeof open !== 'function') throw new TypeError('[pluxel/sqlite] sqlite() requires a driver')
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
