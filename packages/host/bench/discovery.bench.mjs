// Run after building Core and Host: vp exec node packages/host/bench/discovery.bench.mjs
import { equal } from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { BasePlugin, PLUXEL_SPEC, Plugin } from '../../core/dist/index.mjs'
import { __setPluginDefinition, PLUGIN_LOWERING_ABI_VERSION } from '../../core/dist/toolchain.mjs'
import { createHost, plugin } from '../dist/index.mjs'
import { createScriptScope } from '@pluxel/agent-sdk/host'

// Register the decorator and definition explicitly for native Node.
class DiscoveryProvider extends BasePlugin {
	static [PLUXEL_SPEC] = { forkable: true }
}
Plugin()(DiscoveryProvider)
__setPluginDefinition(DiscoveryProvider, {
	abiVersion: PLUGIN_LOWERING_ABI_VERSION,
	kind: 'plugin',
	forkable: true,
	definition: {
		entry: { kind: 'source-entry', sourceSpace: 'bench', path: 'discovery.bench.mjs' },
		exportName: 'DiscoveryProvider',
	},
})

for (const forkCount of [1_000, 10_000]) {
	await using host = await createHost({
		plugins: [
			plugin(DiscoveryProvider, {
				forks: Object.fromEntries(
					Array.from({ length: forkCount }, (_, index) => [`fork-${index}`, {}]),
				),
			}),
		],
		document: 'session',
	})
	await host.start()
	await using scope = createScriptScope({ ctx: host.ctx })
	const times = []
	for (let sample = 0; sample < 3; sample++) {
		let cursor
		let count = 0
		const start = performance.now()
		do {
			const page = await scope.sdk.plugins.list({ limit: 50, cursor })
			count += page.nodes.length
			cursor = page.nextCursor ?? undefined
		} while (cursor !== undefined)
		equal(count, forkCount + 1)
		times.push(performance.now() - start)
	}
	process.stdout.write(`${JSON.stringify({ forkCount, pageSize: 50, traversalMs: times })}\n`)
}
