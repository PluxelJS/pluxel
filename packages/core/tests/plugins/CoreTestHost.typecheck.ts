import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import { definePluginRef, PLUXEL_SPEC, type BasePlugin, type PluginConstructor } from '@pluxel/core'
import type { CoreTestHost } from '@pluxel/core/internal/test'

const SearchConfig = v.object({ shardName: v.string(), limit: v.optional(v.number(), 10) })

declare abstract class SearchCapability extends BasePlugin {
	abstract find(): string
}

declare class SearchIndex extends SearchCapability {
	static readonly [PLUXEL_SPEC]: {
		readonly forkable: true
		readonly config: typeof SearchConfig
	}
	find(): string
}

declare class SnapshotReader extends BasePlugin {
	read(): void
}

declare const unannotated: PluginConstructor
declare const externalRef: ReturnType<typeof definePluginRef<SearchIndex>>

const shard = SearchIndex.fork('shard')

export async function coreTestHostTypes(host: CoreTestHost): Promise<void> {
	const single = await host.add(SearchIndex, { initialConfig: { shardName: 'main' } })
	expectTypeOf(single).toEqualTypeOf<SearchIndex>()
	const forked = await host.add(shard, { initialConfig: { shardName: 'shard' } })
	expectTypeOf(forked).toEqualTypeOf<SearchIndex>()
	const tuple = await host.add([SearchIndex, shard, SnapshotReader])
	expectTypeOf(tuple).toEqualTypeOf<readonly [SearchIndex, SearchIndex, SnapshotReader]>()
	await host.commit((change) => {
		change.add(SearchIndex, { initialConfig: { shardName: 'main' } })
		change.config.patch(shard, { shardName: 'next', limit: 20 })
		return undefined
	})
	await host.add(unannotated, { initialConfig: { dynamic: true } })

	// @ts-expect-error Abstract tokens are not concrete Plugin targets.
	await host.add(SearchCapability)
	// @ts-expect-error Pure default node addresses do not carry implementation evidence.
	await host.add(SearchIndex.nodeAddress())
	// @ts-expect-error Pure fork node addresses do not carry implementation evidence.
	await host.add(shard.nodeAddress())
	// @ts-expect-error Zero-load PluginRef addresses cannot be started directly.
	await host.add(externalRef.forkNodeAddress('east'))
	// @ts-expect-error Zero-load PluginRef cannot be passed as a test target.
	await host.add(externalRef)
	// @ts-expect-error Unconfigured Plugins reject initialConfig.
	await host.add(SnapshotReader, { initialConfig: { any: 1 } })
	// @ts-expect-error Configured Plugins enforce [PLUXEL_SPEC] input types on default nodes.
	await host.add(SearchIndex, { initialConfig: { shardName: 42 } })
	// @ts-expect-error Configured forkable Plugins enforce [PLUXEL_SPEC] input types on forks.
	await host.add(shard, { initialConfig: { shardName: 42 } })
	// @ts-expect-error Configured Plugins enforce [PLUXEL_SPEC] input types in change.config.patch.
	await host.commit((change) => change.config.patch(shard, { shardName: 42 }))
	// @ts-expect-error Unconfigured Plugins reject change.config.patch.
	await host.commit((change) => change.config.patch(SnapshotReader, {}))
	// @ts-expect-error The draft is confined to a synchronous callback.
	await host.commit(async (change) => change.add(SearchIndex))
	// @ts-expect-error Batch add does not accept per-node initialization through this overload.
	await host.add([SearchIndex, shard], { initialConfig: {} })
	await host.commit((change) =>
		change.dependencies.setDefault({
			token: SearchCapability,
			// @ts-expect-error A global default selects a concrete default provider constructor.
			provider: shard,
		}),
	)
	await host.commit((change) =>
		change.dependencies.setOverride({
			consumer: SnapshotReader,
			token: SearchCapability,
			provider: shard,
		}),
	)
	// @ts-expect-error Replacement selects concrete Plugin constructors.
	await host.replaceDefinition(shard, SearchIndex)
	// @ts-expect-error The author-side host does not expose root Context authority.
	void host.ctx
	// @ts-expect-error CoreTestHost exposes close(), not dispose().
	await host.dispose()
}
