import type { PGlite, PGliteOptions } from '@electric-sql/pglite'
import type { PgDriver } from '../../pg'

/** Native PGlite configuration creates a Host-owned client on first use; an existing client is borrowed. */
export function pglite(options: PGliteOptions | PGlite = {}): PgDriver {
	if (!options || typeof options !== 'object' || Array.isArray(options))
		throw new TypeError('[pluxel/pg] pglite requires PGliteOptions or PGlite')
	const config = 'query' in options ? options : { ...options }
	return async () => {
		const { createPgliteDatabaseAdapter } = await import('./adapters/pglite')
		return createPgliteDatabaseAdapter(config)
	}
}
