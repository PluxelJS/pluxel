import { expect, it } from 'vitest'
import { BasePlugin, DetachedPluginTargetError, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import {
	createCoreTestHost,
	getCoreTestHostContext,
	PluginLifecycleAssertionError,
	type CorePluginTestChange,
} from '@pluxel/core/internal/test'
import { lowerTestReplacement } from './lowering-helper'

@Plugin()
export class SearchIndex extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
}

const shard = SearchIndex.fork('shard')

it('requires exact source evidence to install a node and withdraws old targets on replacement', async () => {
	await using host = createCoreTestHost()
	const root = getCoreTestHostContext(host)
	const revisions: Array<BasePlugin | undefined> = []
	root.effects.defer(
		requirePluginService(root).watchInstance(shard.nodeAddress(), (instance) =>
			revisions.push(instance),
		),
	)
	await expect(host.add(shard.nodeAddress() as never)).rejects.toThrow(
		/concrete Plugin class|fork/i,
	)
	for (const detached of [{ ...shard }, Object.assign({}, shard)]) {
		await expect(host.add(detached as never)).rejects.toThrow(DetachedPluginTargetError)
	}
	expect(host.isRunning(shard)).toBe(false)

	class RevisedIndex extends BasePlugin {
		static readonly [PLUXEL_SPEC] = { forkable: true } as const
	}
	lowerTestReplacement(SearchIndex, RevisedIndex)
	await expect(
		host.commit((change) => {
			change.add(shard)
			return change.add(RevisedIndex.fork('shard'))
		}),
	).rejects.toThrow(/conflicting.*implementations/i)

	await host.commit((change) => {
		change.add(SearchIndex)
		change.add(shard)
		return change.add(shard)
	})
	const first = host.require(SearchIndex)
	const originalShard = host.require(shard)
	expect(originalShard.constructor).toBe(SearchIndex)
	expect(await host.add(SearchIndex)).toBe(first)
	await host.replaceDefinition(SearchIndex, RevisedIndex)
	for (const obsolete of [SearchIndex, shard] as const) {
		expect(() => host.require(obsolete)).toThrow(/stale plugin target/i)
	}
	const currentShard = RevisedIndex.fork('shard')
	const revised = host.require(currentShard)
	expect(revised).toBeInstanceOf(RevisedIndex)
	await host.remove(currentShard)
	expect(revisions).toEqual([undefined, originalShard, revised, undefined])
})

it('discards an invalid draft and rejects commands retained past the callback', async () => {
	await using host = createCoreTestHost()
	await expect(
		host.commit((async (draft: CorePluginTestChange) => draft.add(SearchIndex)) as never),
	).rejects.toThrow(/synchronous/i)
	await expect(host.commit(() => undefined)).rejects.toThrow(/at least one change/i)
	await expect(
		host.commit((change) => {
			change.add(SearchIndex)
			return change.remove(SearchIndex)
		}),
	).rejects.toThrow(/conflicting/i)
	expect(host.isRunning(SearchIndex)).toBe(false)

	let retained: CorePluginTestChange | undefined
	await host.commit((change) => {
		retained = change
		return change.add(SearchIndex)
	})
	expect(() => retained!.remove(SearchIndex)).toThrow(/cannot escape/i)
	expect(host.isRunning(SearchIndex)).toBe(true)
})

let loadStarted: ReturnType<typeof Promise.withResolvers<void>>
let finishLoad: ReturnType<typeof Promise.withResolvers<void>>
let readerReleased: boolean

@Plugin()
export class SnapshotReader extends BasePlugin {
	protected override async init() {
		loadStarted.resolve()
		await finishLoad.promise
		return () => {
			readerReleased = true
		}
	}
}

it('closes the test host after its admitted load and rejects later operations', async () => {
	loadStarted = Promise.withResolvers()
	finishLoad = Promise.withResolvers()
	readerReleased = false
	await using host = createCoreTestHost()
	const loading = host.add(SnapshotReader)
	let releasedAtClose: Promise<boolean> | undefined
	try {
		await loadStarted.promise
		expect(() => host.isRunning(SnapshotReader)).toThrow(/in progress/i)
		await expect(host.add(SearchIndex)).rejects.toThrow(/literal batch|commit\(callback\)/i)
		const closing = host.close()
		releasedAtClose = closing.then(() => readerReleased)
		expect(host[Symbol.asyncDispose]()).toBe(closing)
		await expect(host.add(SearchIndex)).rejects.toThrow(/closing or closed/i)
	} finally {
		finishLoad.resolve()
		await Promise.all([loading, host.close()])
	}
	expect(await releasedAtClose).toBe(true)
	expect(() => host.isRunning(SnapshotReader)).toThrow(/closing or closed/i)
})

@Plugin()
export class OfflineReader extends BasePlugin {
	protected override init() {
		throw new Error('snapshot unavailable')
	}
}

it('reports strict add failure with a portable lifecycle summary', async () => {
	await using host = createCoreTestHost()
	const root = getCoreTestHostContext(host)
	const reports: string[] = []
	root.effects.defer(
		requirePluginService(root).subscribeCommitted((summary) => {
			reports.push(...summary.lifecycleReport.issues.map((issue) => issue.kind))
		}),
	)
	const failure = await host.add(OfflineReader).catch((error: unknown) => error)
	expect(failure).toBeInstanceOf(PluginLifecycleAssertionError)
	expect(failure).toMatchObject({
		code: 'plugin_test_lifecycle_assertion_failed',
		operation: 'add',
	})
	const { summary } = failure as PluginLifecycleAssertionError
	const [issue] = summary.lifecycleReport.issues
	expect(issue).toMatchObject({
		kind: 'start_failed',
		phase: 'start',
		message: 'snapshot unavailable',
	})
	expect(issue?.plugin).toEqual(OfflineReader.nodeAddress())
	expect(Object.isFrozen(summary.lifecycleReport.issues)).toBe(true)
	expect(reports).toEqual(['start_failed'])
	expect(host.isRunning(OfflineReader)).toBe(false)
})
