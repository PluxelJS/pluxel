import type { SERVICE_ACCESS } from '@pluxel/core'
import { defineHostService, installScopeService, type HostService } from '@pluxel/host/application'
import type { PgDatabase } from 'drizzle-orm/pg-core'
import type { PgQueryResultHKT, PgTransaction } from 'drizzle-orm/pg-core/session'
import type { ExtractTablesWithRelations } from 'drizzle-orm/relations'
import {
	freezeDatabaseDefinition,
	databaseSchema,
	type DatabaseEvolutionMode,
} from './database/artifact'
import { bindDatabaseOwner } from './database/owner'
import { readPgDriver, type PgDriver } from './database/pg/driver'

export type { PgDriver } from './database/pg/driver'

export declare namespace Pg {
	export type Evolution = DatabaseEvolutionMode

	export type Requirements = Readonly<{
		extensions?: readonly string[]
	}>

	export interface Definition<Schema extends Record<string, unknown> = Record<string, unknown>> {
		readonly dialect: 'postgresql'
		readonly schema: Schema
		readonly evolution: Evolution
		readonly requirements: Requirements
	}

	export type Client<Db extends Definition> = PgDatabase<PgQueryResultHKT, Db['schema']>

	export type Transaction<Db extends Definition> = PgTransaction<
		PgQueryResultHKT,
		Db['schema'],
		ExtractTablesWithRelations<Db['schema']>
	>

	export interface Handle<Db extends Definition = Definition> {
		/** Run a read-only transaction using the owner's schema. */
		read<Result>(callback: (db: Client<Db>) => Result | Promise<Result>): Promise<Result>
		/** Commit when the callback succeeds and roll back when it throws or rejects. */
		transaction<Result>(
			callback: (tx: Transaction<Db>) => Result | Promise<Result>,
		): Promise<Result>
	}
}

export function definePgDatabase<const TSchema extends Record<string, unknown>>(input: {
	schema: TSchema
	requirements?: Pg.Requirements
	evolution?: Pg.Evolution
}): Pg.Definition<TSchema> {
	const schema = databaseSchema('postgresql', input)
	const { requirements = {} } = input
	if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) {
		throw new TypeError('[pluxel/pg] requirements must be an object')
	}
	const { extensions = [] } = requirements
	if (!Array.isArray(extensions)) {
		throw new TypeError('[pluxel/pg] requirements.extensions must be an array')
	}
	for (const extension of extensions) {
		if (typeof extension !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(extension)) {
			throw new TypeError(
				'[pluxel/pg] requirements.extensions contains an invalid PostgreSQL extension name',
			)
		}
	}
	return freezeDatabaseDefinition(
		{
			...schema,
			requirements: Object.freeze({
				extensions: Object.freeze([...extensions]),
			}),
		},
		arguments[1],
	)
}

/** PostgreSQL access scoped to the calling Plugin and its migration history. */
export interface Pg {
	readonly [SERVICE_ACCESS]?: 'owner'
}

/** PostgreSQL access scoped to the calling Plugin and its migration history. */
export abstract class Pg {
	static readonly access = 'owner' as const

	/** Prepare this Plugin's database and reuse its handle for subsequent calls with the same definition. */
	abstract use<Definition extends Pg.Definition>(
		definition: Definition,
	): Promise<Pg.Handle<Definition>>
}

/** Install the owner-scoped Pg service with a driver opened once per Host on first use. */
export function pg(driver: PgDriver): HostService {
	const open = readPgDriver(driver)
	const scope = installScopeService(Pg, {
		create(owner) {
			const acquire = bindDatabaseOwner(owner, 'postgresql')
			return Object.freeze({
				use<Definition extends Pg.Definition>(definition: Definition) {
					return acquire(definition, async (ownerId, artifact) => {
						const { acquirePgDatabase } = await import('./database/pg/coordinator')
						return acquirePgDatabase(owner, ownerId, definition, artifact, open)
					})
				},
			})
		},
	})
	return defineHostService({ name: 'Pg', provides: [scope] })
}
