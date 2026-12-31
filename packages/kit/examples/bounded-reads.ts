import { discardBody, readBoundedBytes } from '@pluxel/kit/bytes'
import { createResourcePool } from '@pluxel/kit/resource'

/** One pool for a single access scope. Consumers treat shared bytes as immutable. */
export function createAssetLoader(
	fetchAsset: (id: string, signal: AbortSignal) => Promise<Response>,
) {
	const pool = createResourcePool<string, Uint8Array>({
		cache: {
			maxEntries: 32,
			maxBytes: 4 * 1024 * 1024,
			weight: (bytes) => bytes.byteLength,
			ttlMs: 60_000,
		},
	})
	return {
		load(id: string, signal?: AbortSignal) {
			return pool.load(
				id,
				async (active) => {
					const response = await fetchAsset(id, active)
					if (!response.ok) {
						discardBody(response)
						throw new Error(`HTTP ${response.status}`)
					}
					return readBoundedBytes(response, 256 * 1024, { signal: active })
				},
				signal ? { signal } : {},
			)
		},
		clear: pool.clear,
	}
}
