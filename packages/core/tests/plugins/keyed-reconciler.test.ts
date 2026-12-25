import {
	createKeyedReconciler,
	KeyedItemUnavailableError,
	type KeyedItemContext,
} from '@pluxel/core'
import {
	BasePlugin,
	Plugin,
	assertPluginLifecycleIssue,
	createCoreInternalTestHost,
	withCoreInternalTestContext,
} from '@pluxel/core/internal/test'
import { expect, it, vi } from 'vitest'

@Plugin()
class Connections extends BasePlugin {
	readonly closed: string[] = []
	readonly items = createKeyedReconciler<number, number>(this.ctx, {
		name: 'connections',
		run: async (id, version, { effects }) => {
			effects.defer(() => {
				this.closed.push(id + version)
				if (id === 'a' && version === 1) throw new Error('connection close failed')
			})
			return { state: 'ready', handle: version }
		},
	})
}

it('reports a failed item cleanup at plugin shutdown while still draining other attempts once', async () => {
	await using host = createCoreInternalTestHost()
	host.add(Connections)
	await host.commit()
	const { items, closed } = host.require(Connections)
	await items.reconcile({ a: 1, b: 1 })
	await items.reconcile({ a: 2, b: 1 })
	expect(items.require('a')).toBe(2)
	expect(closed).toEqual(['a1'])

	host.remove(Connections)
	const summary = await host.commitAllowFail()
	expect(closed.sort()).toEqual(['a1', 'a2', 'b1'])
	assertPluginLifecycleIssue(summary, Connections, {
		kind: 'drain_failed',
		message: 'connection close failed',
	})
})

it('keeps the previous resources intact if comparing the desired items fails', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const started: string[] = []
		const items = createKeyedReconciler<number, AbortSignal>(ctx, {
			name: 'connections',
			equals(prev, next) {
				if (next < 0) throw new Error('invalid version')
				return prev === next
			},
			async run(id, _spec, { signal }) {
				started.push(id)
				return { state: 'ready', handle: signal }
			},
		})
		await items.reconcile({ a: 1, b: 1 })
		const old = items.require('a')
		await expect(items.reconcile({ c: 1, a: 2, b: -1 })).rejects.toThrow('invalid version')
		expect(old.aborted).toBe(false)
		expect(items.require('a')).toBe(old)
		expect(items.ids()).toEqual(['a', 'b'])
		expect(started).toEqual(['a', 'b'])
	})
})

it('publishes the entire change before an abort listener can request a newer version', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		let observed: unknown
		let latest: Promise<unknown> | undefined
		const items = createKeyedReconciler<number, number>(ctx, {
			name: 'items',
			async run(id, spec, { signal }) {
				if (id === 'a' && spec === 1) {
					signal.addEventListener('abort', () => {
						observed = [items.ids(), items.get('b'), items.status('b')?.state]
						latest = items.reconcile({ b: 3 })
					})
				}
				return { state: 'ready', handle: spec }
			},
		})
		await items.reconcile({ a: 1, b: 1 })
		await items.reconcile({ a: 2, b: 2, c: 2 })
		await latest
		expect(observed).toEqual([['a', 'b', 'c'], undefined, 'starting'])
		expect(items.ids()).toEqual(['b'])
		expect(items.require('b')).toBe(3)
	})
})

it('runs different items concurrently and drains before starting the newest version of an id', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const first = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const draining = Promise.withResolvers<void>()
		const started: string[] = []
		let signal: AbortSignal | undefined
		const items = createKeyedReconciler<number, number>(ctx, {
			name: 'items',
			async run(id, spec, item) {
				started.push(id + spec)
				if (id === 'a' && spec === 1) {
					signal = item.signal
					item.effects.defer(async () => {
						draining.resolve()
						await release.promise
					})
					await first.promise
				}
				return { state: 'ready', handle: spec }
			},
		})
		try {
			const initial = items.reconcile(
				new Map([
					['a', 1],
					['b', 1],
				]),
			)
			await Promise.resolve()
			expect(started).toEqual(['a1', 'b1'])
			const outdated = items.reconcile({ a: 2, b: 1 })
			const latest = items.reconcile({ b: 1, a: 3 })
			expect(signal?.aborted).toBe(true)
			expect(items.ids()).toEqual(['b', 'a'])
			expect(Object.keys(items.snapshot())).toEqual(items.ids())
			expect(items.get('a')).toBeUndefined()
			first.resolve()
			await draining.promise
			expect(started).toEqual(['a1', 'b1'])
			release.resolve()
			await expect(latest).resolves.toMatchObject({ restarted: ['a'], unchanged: ['b'] })
			await Promise.all([initial, outdated])
			expect(started).toEqual(['a1', 'b1', 'a3'])
			expect(items.require('a')).toBe(3)
		} finally {
			first.resolve()
			release.resolve()
		}
	})
})

it('drains failed attempts and retries only changed or explicitly requested ids', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const events: string[] = []
		const items = createKeyedReconciler<number, string>(ctx, {
			name: 'items',
			async run(id, spec, { effects }) {
				events.push('run ' + id)
				effects.defer(() => {
					events.push('close ' + id)
				})
				if (spec === 0) throw new Error('connection failed')
				return { state: 'ready', handle: id }
			},
		})
		const first = await items.reconcile({ bad: 0, good: 1 })
		expect(first.failed).toEqual([{ id: 'bad', message: 'Item failed to start.' }])
		expect(events).toEqual(['run bad', 'run good', 'close bad'])
		await items.reconcile({ bad: 0, good: 2 })
		expect(events.filter((event) => event === 'run bad')).toHaveLength(1)
		await expect(items.retry('bad')).resolves.toMatchObject({ state: 'error' })
		expect(events.filter((event) => event === 'run bad')).toHaveLength(2)
		await expect(items.reconcile({ bad: 1 })).resolves.toMatchObject({
			restarted: ['bad'],
			removed: ['good'],
		})
		expect(items.require('bad')).toBe('bad')
		expect(items.ids()).toEqual(['bad'])
	})
})

it('withdraws a failed running handle synchronously and waits for cleanup before retry', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const release = Promise.withResolvers<void>()
		const drained = Promise.withResolvers<void>()
		const attempts: KeyedItemContext<string>[] = []
		const items = createKeyedReconciler<string, number, string>(ctx, {
			name: 'items',
			async run(_id, _spec, attempt) {
				attempts.push(attempt)
				if (attempts.length === 1)
					attempt.effects.defer(async () => {
						drained.resolve()
						await release.promise
					})
				return { state: 'ready', handle: attempts.length }
			},
		})
		let changes = 0
		const unsubscribe = items.subscribe(() => {
			changes++
		})
		try {
			await items.reconcile({ a: 'first' })
			attempts[0]!.setStatus({ state: 'degraded', message: 'disconnected' })
			expect(items.require('a')).toBe(1)
			attempts[0]!.setStatus({ state: 'error', code: 'REVOKED', message: 'revoked' })
			expect(items.get('a')).toBeUndefined()
			expect(() => items.require('a')).toThrow(KeyedItemUnavailableError)
			expect(attempts[0]!.signal.aborted).toBe(true)
			await drained.promise
			const retrying = items.retry('a')
			expect(attempts).toHaveLength(1)
			attempts[0]!.setStatus({ state: 'ready', summary: 'obsolete' })
			expect(items.status('a')).toMatchObject({ state: 'starting' })
			expect(unsubscribe()).toBeUndefined()
			const before = changes
			release.resolve()
			await retrying
			expect(items.require('a')).toBe(2)
			expect(changes).toBe(before)
		} finally {
			release.resolve()
		}
	})
})

it('lets an abort listener retry a failed item without overwriting the new status', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const items = createKeyedReconciler<number, KeyedItemContext<unknown>>(ctx, {
			name: 'items',
			async run(_id, _spec, attempt) {
				return { state: 'ready', handle: attempt }
			},
		})
		await items.reconcile({ a: 1 })
		const first = items.require('a')
		let observed: string | undefined
		let retrying: Promise<unknown> | undefined
		first.signal.addEventListener('abort', () => {
			observed = items.status('a')?.state
			retrying = items.retry('a')
		})
		first.setStatus({ state: 'error', message: 'lost connection' })
		expect(observed).toBe('error')
		expect(items.status('a')?.state).toBe('starting')
		await retrying
		expect(items.require('a')).not.toBe(first)
	})
})

it('drains an explicitly failed attempt while its run is still settling', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const started = Promise.withResolvers<KeyedItemContext<unknown>>()
		const drained = Promise.withResolvers<void>()
		const items = createKeyedReconciler<number, number>(ctx, {
			name: 'items',
			async run(_id, spec, item) {
				item.effects.defer(() => drained.resolve())
				started.resolve(item)
				await drained.promise
				return { state: 'ready', handle: spec }
			},
		})
		const notifications: string[] = []
		const unsubscribe = items.subscribe(() => {
			const status = items.status('key')
			if (status) notifications.push(status.state)
		})
		try {
			const report = items.reconcile({ key: 1 })
			const attempt = await started.promise
			attempt.setStatus({ state: 'error', code: 'REVOKED', message: 'Revoked.' })
			expect(attempt.signal.aborted).toBe(true)
			await expect(report).resolves.toMatchObject({ failed: [{ id: 'key', code: 'REVOKED' }] })
			expect(items.get('key')).toBeUndefined()
			expect(notifications).toEqual(['starting', 'error'])
		} finally {
			unsubscribe()
			drained.resolve()
		}
	})
})

it('aborts reconcile() and retry() on pre-aborted and in-flight AbortSignal', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const started = Promise.withResolvers<AbortSignal>()
		const retryStarted = Promise.withResolvers<AbortSignal>()
		let runCount = 0
		const items = createKeyedReconciler<number, number>(ctx, {
			name: 'cancellable',
			async run(_id, spec, item) {
				runCount++
				if (spec === 1) {
					started.resolve(item.signal)
					await new Promise<void>((resolve) =>
						item.signal.addEventListener('abort', () => resolve(), { once: true }),
					)
					return { state: 'error', message: 'aborted' }
				}
				if (spec === 2 && runCount === 3) {
					retryStarted.resolve(item.signal)
					await new Promise<void>((resolve) =>
						item.signal.addEventListener('abort', () => resolve(), { once: true }),
					)
					return { state: 'error', message: 'retry-aborted' }
				}
				return { state: 'ready', handle: spec }
			},
		})

		// Pre-aborted reconcile rejects immediately without starting items.
		const preReason = new Error('pre-aborted')
		await expect(items.reconcile({ a: 1 }, { signal: AbortSignal.abort(preReason) })).rejects.toBe(
			preReason,
		)
		expect(runCount).toBe(0)

		// Mid-flight reconcile abort rejects with signal reason and aborts the active item attempt.
		const reconcileController = new AbortController()
		const reconcileReason = new Error('reconcile-cancelled')
		const reconciling = items.reconcile({ a: 1 }, { signal: reconcileController.signal })
		const itemSignal = await started.promise
		expect(itemSignal.aborted).toBe(false)
		reconcileController.abort(reconcileReason)
		await expect(reconciling).rejects.toBe(reconcileReason)
		expect(itemSignal.aborted).toBe(true)

		// Establish a ready item, then test pre-aborted and mid-flight retry abort.
		await items.reconcile({ a: 2 })
		expect(items.require('a')).toBe(2)

		const preRetryReason = new Error('pre-retry-aborted')
		await expect(items.retry('a', { signal: AbortSignal.abort(preRetryReason) })).rejects.toBe(
			preRetryReason,
		)

		const retryController = new AbortController()
		const retryReason = new Error('retry-cancelled')
		const retrying = items.retry('a', { signal: retryController.signal })
		const retryItemSignal = await retryStarted.promise
		retryController.abort(retryReason)
		await expect(retrying).rejects.toBe(retryReason)
		expect(retryItemSignal.aborted).toBe(true)
	})
})

it('logs reconciler identity and error objects for listener, start and cleanup failures', async () => {
	await withCoreInternalTestContext(async (ctx) => {
		const errorSpy = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
		const listenerError = new Error('listener boom')
		const startError = new Error('start boom')
		const cleanupError = new Error('cleanup boom')
		const items = createKeyedReconciler<number, number>(ctx, {
			name: 'workers',
			async run(id, spec, { effects, logger }) {
				vi.spyOn(logger, 'error').mockImplementation((...args: unknown[]) => {
					errorSpy(...(args as Parameters<typeof ctx.logger.error>))
				})
				if (spec === 0) throw startError
				effects.defer(() => {
					throw cleanupError
				})
				return { state: 'ready', handle: spec }
			},
		})
		const unsubscribe = items.subscribe(() => {
			throw listenerError
		})
		try {
			await items.reconcile({ bad: 0, good: 1 })
			await items.reconcile({ bad: 0 })
		} finally {
			unsubscribe()
		}

		expect(errorSpy).toHaveBeenCalledWith('Keyed reconciler {reconciler} listener failed.', {
			reconciler: 'workers',
			error: listenerError,
		})
		expect(errorSpy).toHaveBeenCalledWith(
			'Keyed reconciler {reconciler} item {id} failed to start.',
			{ error: startError },
		)
		expect(errorSpy).toHaveBeenCalledWith('Keyed reconciler {reconciler} item cleanup failed.', {
			reconciler: 'workers',
			error: expect.objectContaining({ errors: [cleanupError] }),
		})
	})
})
