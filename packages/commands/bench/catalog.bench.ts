import { test } from 'vitest'
import { createCommandCatalog } from '../src/adapters/catalog'
import type { CommandManifest } from '../src/manifest'

// Isolate catalog cost from schema compilation, hashing and RPC. Manifest paths are
// already sorted by segment when the gateway builds this index.
function fixture(size: number): CommandManifest {
	const common = {
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		outputSchema: { type: 'string' },
		annotations: { effect: 'read' as const },
		contractHash: 'a'.repeat(64),
	}
	const commands = Array.from({ length: size }, (_, i) => ({
		...common,
		path: `project${String(Math.floor(i / 20)).padStart(3, '0')}.readReport${String(i % 20).padStart(2, '0')}`,
		description: i % 20 === 0 ? '查询本周报表 Weekly report' : 'Read a project report',
	}))
	return { schemaVersion: 6, commands, digest: 'b'.repeat(64) }
}

for (const size of [100, 1_000, 10_000]) {
	// oxlint-disable-next-line vitest/expect-expect -- Measure a fixed workload without timing assertions.
	test(`command catalog, ${size} paths`, async ({ bench }) => {
		const manifest = fixture(size)
		const catalog = createCommandCatalog(manifest)
		const path = manifest.commands.at(-1)!.path
		const prefix = path.split('.')[0]!
		await bench.compare(
			bench('build index', () => {
				createCommandCatalog(manifest)
			}),
			bench('browse last group', () => {
				catalog.search({ prefix })
			}),
			bench('path substring', () => {
				catalog.search({ query: 'port12' })
			}),
			bench('Chinese', () => {
				catalog.search({ query: '本周报表' })
			}),
			bench('common word', () => {
				catalog.search({ query: 'report' })
			}),
			bench('get', () => {
				catalog.get({ paths: [path] })
			}),
			{ time: 250, warmupTime: 60, iterations: 3, warmupIterations: 1 },
		)
	})
}
