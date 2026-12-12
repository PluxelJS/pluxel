import {
	createKeyedReconciler,
	KeyedItemUnavailableError,
	type KeyedItemContext,
} from '@pluxel/core'
import { withCoreInternalTestContext } from '@pluxel/core/internal/test'
import { expect, it } from 'vitest'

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
