import type { ChokidarOptions } from 'chokidar'

/** Keep native directory notifications idle until an edit. Chokidar 6 replays trailing changes. */
export function hostFileWatchOptions(): ChokidarOptions {
	// Chokidar reads these process-wide overrides on construction. Validate before replacing
	// a live observer, without changing the environment or selecting a different Vite backend.
	const polling = process.env.CHOKIDAR_USEPOLLING
	if (polling !== undefined && !/^(?:true|false|1|0)$/i.test(polling))
		throw new TypeError(
			`[host-vite] CHOKIDAR_USEPOLLING=${JSON.stringify(polling)} must be true, false, 1 or 0`,
		)
	const interval = process.env.CHOKIDAR_INTERVAL
	const pollingInterval = interval === undefined ? 100 : Number(interval)
	if (!Number.isInteger(pollingInterval) || pollingInterval < 1 || pollingInterval > 2_147_483_647)
		throw new TypeError(
			`[host-vite] CHOKIDAR_INTERVAL=${JSON.stringify(interval)} must be an integer from 1 to 2147483647 milliseconds`,
		)
	// Explicit atomic handling also covers opt-in polling, where Chokidar otherwise disables it.
	return { backend: 'auto', atomic: true, pollingInterval, pollingBinaryInterval: pollingInterval }
}
