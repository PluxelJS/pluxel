import type { D1Database } from '@cloudflare/workers-types'
import {
	formatPluginNodeReference,
	resolvePluginNodeAddress,
	type PluginNodeTarget,
} from '@pluxel/core'
import { verifyD1History } from './d1-state'
import { createSqliteDriver } from './driver'
import type { SqliteDriver } from '../../sqlite'

export interface D1Binding {
	readonly owner: PluginNodeTarget
	readonly database: D1Database
}

/** Borrow one deployed D1 database per Plugin or fork target. */
export function d1(bindings: readonly D1Binding[]): SqliteDriver {
	if (!Array.isArray(bindings)) {
		throw new TypeError('[pluxel/sqlite/d1] d1() requires an array of { owner, database } bindings')
	}
	const databases = new Map<string, D1Database>()
	for (const entry of bindings) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new TypeError(
				'[pluxel/sqlite/d1] each D1 binding must be an { owner, database } object',
			)
		}
		for (const key of Reflect.ownKeys(entry)) {
			if (key !== 'owner' && key !== 'database') {
				throw new TypeError(`[pluxel/sqlite/d1] unexpected D1 binding field "${String(key)}"`)
			}
		}
		const owner = formatPluginNodeReference(resolvePluginNodeAddress(entry.owner))
		if (databases.has(owner)) {
			throw new TypeError(`[pluxel/sqlite/d1] duplicate D1 binding for owner "${owner}"`)
		}
		if (!entry.database || typeof entry.database.prepare !== 'function') {
			throw new TypeError(`[pluxel/sqlite/d1] invalid D1 database binding for owner "${owner}"`)
		}
		databases.set(owner, entry.database)
	}
	return createSqliteDriver(async (owner, definition, artifact) => {
		const binding = databases.get(owner)
		if (!binding)
			throw new Error(`[pluxel/sqlite/d1] no D1 binding configured for owner "${owner}"`)
		let count: number
		try {
			count = await verifyD1History(binding, owner, artifact)
		} catch (cause) {
			throw new Error(
				`[pluxel/sqlite/d1] could not verify the D1 binding for "${owner}": ${cause instanceof Error ? cause.message : String(cause)}. Check the deployment and its migrateD1 result.`,
				{ cause },
			)
		}
		if (count !== artifact.migrations.length) {
			throw new Error(
				`[pluxel/sqlite/d1] owner "${owner}" has ${count} of ${artifact.migrations.length} migrations. Run migrateD1 for this release before starting the plugin.`,
			)
		}
		const { drizzle } = await import('drizzle-orm/d1')
		return {
			db: drizzle(binding, { schema: definition.schema }),
			supportsInteractiveTransactions: false,
		}
	})
}
