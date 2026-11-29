import { defineHostService, installScopeService, type HostService } from '@pluxel/host/application'
import {
	freezeDatabaseDefinition,
	databaseSchema,
	type DatabaseArtifact,
	type DatabaseEvolution,
	type DatabaseSchema,
} from './database/artifact'
import { bindDatabaseOwner, runDatabaseOperation } from './database/owner'
import type { DriverDatabase, PluginDatabaseHandle } from './database/sqlite/handle'

export type { DatabaseEvolution } from './database/artifact'
export type { PluginDatabaseHandle } from './database/sqlite/handle'

export type DatabaseDefinition<Schema extends Record<string, unknown> = Record<string, unknown>> =
	DatabaseSchema<'sqlite', Schema>

export function defineDatabase<const Schema extends Record<string, unknown>>(input: {
	schema: Schema
	evolution?: DatabaseEvolution
}): DatabaseDefinition<Schema> {
	const definition = databaseSchema('sqlite', input)
	return freezeDatabaseDefinition(definition, arguments[1])
}

/** SQLite access scoped to the calling plugin. The Host installs the driver. */
export abstract class Sqlite {
	static readonly access = 'owner' as const

	abstract use<Definition extends DatabaseDefinition>(
		definition: Definition,
	): Promise<PluginDatabaseHandle<Definition>>
}

/** Open a database for one plugin owner and its migration history. */
export type SqliteDriver = <Schema extends Record<string, unknown>>(
	ownerId: string,
	definition: DatabaseDefinition<Schema>,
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
				use<Definition extends DatabaseDefinition>(
					definition: Definition,
				): Promise<PluginDatabaseHandle<Definition>> {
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
