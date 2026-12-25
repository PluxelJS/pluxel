import type { Pool, PoolConfig } from 'pg'
import type { PgDriver } from '../../pg'
import { createPgDriver } from './driver'

/** Native pg configuration creates a Host-owned pool on first use; an existing pool is borrowed. */
export function nodePostgres(options: PoolConfig | Pool = {}): PgDriver {
	if (!options || typeof options !== 'object' || Array.isArray(options))
		throw new TypeError('[pluxel/pg] nodePostgres requires pg PoolConfig or Pool')
	const config = 'query' in options ? options : { ...options }
	// pg hides the password on Pool.options, which is also valid input for a new pool.
	if ('password' in options && !('password' in config))
		Object.defineProperty(config, 'password', { value: options.password })
	if (
		'max' in config &&
		config.max !== undefined &&
		(!Number.isInteger(config.max) || config.max <= 0)
	)
		throw new TypeError('[pluxel/pg] pg max must be a positive integer')
	return createPgDriver(async (onError) => {
		const { createPostgresDatabaseAdapter } = await import('./adapters/postgres')
		return createPostgresDatabaseAdapter(config, onError)
	})
}
