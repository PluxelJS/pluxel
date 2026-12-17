import { deferred } from './helpers'
import { describe, expect, it, vi } from 'vitest'
import { createResourcePool, SharedRequest, type RequestOutcome } from '@pluxel/kit/resource'

describe('SharedRequest', () => {
	it('shares execution, drops cancelled readers and grants exclusive access to the last reader', async () => {
		const gate = deferred<Uint8Array>()
		const original = Uint8Array.of(1, 2)
		const run = vi.fn<(signal: AbortSignal) => Promise<Uint8Array>>(() => gate.promise)
		const settle = vi.fn<(outcome: RequestOutcome<Uint8Array>) => void>()
		const request = new SharedRequest(run, { settle })
		const stop = new AbortController()
		const stopReason = new Error('reader stopped')
		const dropped = request.join(stop.signal)
		const keys: boolean[] = []
		const borrow = () =>
			request.join(undefined, (value, last) => {
				keys.push(last)
				return last ? value : value.slice()
			})
		const left = borrow()
		const right = borrow()
		stop.abort(stopReason)
		await expect(dropped).rejects.toBe(stopReason)
		expect(run).toHaveBeenCalledTimes(1)
		expect(run.mock.calls[0]![0].aborted).toBe(false)
		gate.resolve(original)
		expect(await left).not.toBe(original)
		expect(await right).toBe(original)
		expect(keys).toEqual([false, true])
		expect(settle).toHaveBeenCalledExactlyOnceWith({ state: 'completed', value: original })
	})

	it('releases abandoned requests synchronously and ignores late completion', async () => {
		const calls: string[] = []
		const stopped = new AbortController()
		const late = deferred<number>()
		const request = new SharedRequest(
			(signal) => {
				signal.addEventListener('abort', () => calls.push('abort'))
				return late.promise
			},
			{ settle: ({ state }) => calls.push(state) },
		)
		const result = request.join(stopped.signal)
		stopped.abort()
		expect(calls).toEqual(['cancelled', 'abort'])
		late.resolve(1)
		await expect(result).rejects.toBe(stopped.signal.reason)
		await late.promise
		expect(calls).toEqual(['cancelled', 'abort'])
	})

	it('reports the deadline to all readers, rejecting without timeoutValue and resolving with explicit timeoutValue', async () => {
		const lateFallback = deferred<number>()
		const settleFallback = vi.fn<(outcome: RequestOutcome<number>) => void>()
		const fallbackRequest = new SharedRequest(() => lateFallback.promise, {
			timeoutMs: 10,
			timeoutValue: -1,
			settle: settleFallback,
		})
		expect(await Promise.all([fallbackRequest.join(), fallbackRequest.join()])).toEqual([-1, -1])
		lateFallback.resolve(2)
		await lateFallback.promise
		expect(settleFallback).toHaveBeenCalledExactlyOnceWith({ state: 'timeout' })

		const lateZero = deferred<number>()
		const zeroFallback = new SharedRequest(() => lateZero.promise, {
			timeoutMs: 10,
			timeoutValue: 0,
		})
		expect(await zeroFallback.join()).toBe(0)
		lateZero.resolve(2)
		await lateZero.promise

		const lateReject = deferred<number>()
		const settleReject = vi.fn<(outcome: RequestOutcome<number>) => void>()
		let loaderSignal: AbortSignal | undefined
		const rejectRequest = new SharedRequest(
			(signal) => {
				loaderSignal = signal
				return lateReject.promise
			},
			{
				timeoutMs: 10,
				settle: settleReject,
			},
		)
		const outcomes = await Promise.allSettled([rejectRequest.join(), rejectRequest.join()])
		expect(outcomes).toHaveLength(2)
		for (const outcome of outcomes) {
			expect(outcome.status).toBe('rejected')
			const reason = outcome.status === 'rejected' ? outcome.reason : undefined
			expect(reason).toBeInstanceOf(DOMException)
			expect(reason).toMatchObject({ name: 'TimeoutError' })
		}
		expect(loaderSignal?.aborted).toBe(true)
		expect(loaderSignal?.reason).toBeInstanceOf(DOMException)
		expect(loaderSignal?.reason).toMatchObject({ name: 'TimeoutError' })
		lateReject.resolve(2)
		await lateReject.promise
		expect(settleReject).toHaveBeenCalledExactlyOnceWith({ state: 'timeout' })

		const lateExplicitUndefined = deferred<number | undefined>()
		const explicitUndefined = new SharedRequest(() => lateExplicitUndefined.promise, {
			timeoutMs: 10,
			timeoutValue: undefined,
		})
		await expect(explicitUndefined.join()).rejects.toMatchObject({ name: 'TimeoutError' })
		lateExplicitUndefined.resolve(1)
		await lateExplicitUndefined.promise
	})

	it('rejects on cancel, late join after close, pre-aborted signals, and Symbol.dispose', async () => {
		const gate = deferred<number>()
		const customCancel = new Error('manual cancel')
		let activeSignal: AbortSignal | undefined
		const cancelled = new SharedRequest((signal) => {
			activeSignal = signal
			return gate.promise
		})
		const waiting = cancelled.join()
		cancelled.cancel(customCancel)
		await expect(waiting).rejects.toBe(customCancel)
		expect(activeSignal?.reason).toBe(customCancel)
		await expect(cancelled.join()).rejects.toBe(customCancel)
		gate.resolve(1)
		await gate.promise

		const defaultCancelGate = deferred<number>()
		const defaultCancelled = new SharedRequest(() => defaultCancelGate.promise)
		const defaultWaiting = defaultCancelled.join()
		defaultCancelled.cancel()
		await expect(defaultWaiting).rejects.toMatchObject({ name: 'AbortError' })
		await expect(defaultCancelled.join()).rejects.toMatchObject({ name: 'AbortError' })
		defaultCancelGate.resolve(1)
		await defaultCancelGate.promise

		const completed = new SharedRequest(async () => 7)
		expect(await completed.join()).toBe(7)
		await expect(completed.join()).rejects.toMatchObject({ name: 'AbortError' })

		const neverStartedRun = vi.fn(async () => 1)
		const preAbortedReason = new Error('pre-aborted')
		const unstarted = new SharedRequest(neverStartedRun)
		await expect(unstarted.join(AbortSignal.abort(preAbortedReason))).rejects.toBe(preAbortedReason)
		expect(neverStartedRun).not.toHaveBeenCalled()

		const activeGate = deferred<number>()
		const active = new SharedRequest(() => activeGate.promise)
		const kept = active.join()
		await expect(active.join(AbortSignal.abort(preAbortedReason))).rejects.toBe(preAbortedReason)
		activeGate.resolve(5)
		expect(await kept).toBe(5)

		const disposableGate = deferred<number>()
		let disposedSignal: AbortSignal | undefined
		let disposedWaiting!: Promise<number>
		{
			using scoped = new SharedRequest((signal) => {
				disposedSignal = signal
				return disposableGate.promise
			})
			disposedWaiting = scoped.join()
		}
		await expect(disposedWaiting).rejects.toMatchObject({ name: 'AbortError' })
		expect(disposedSignal?.aborted).toBe(true)
		disposableGate.resolve(1)
		await disposableGate.promise
	})

	it('rejects every waiter on failure while isolating projection failures', async () => {
		const failed = new SharedRequest(
			async () => {
				throw new Error('fetch failed')
			},
			{ settle: vi.fn<(outcome: RequestOutcome<never>) => void>() },
		)
		const results = await Promise.allSettled([failed.join(), failed.join()])
		expect(results.map((item) => item.status)).toEqual(['rejected', 'rejected'])
		const valid = new SharedRequest(async () => 1, {
			settle: vi.fn<(outcome: RequestOutcome<number>) => void>(),
		})
		const bad = valid.join(undefined, () => {
			throw new Error('bad projection')
		})
		const good = valid.join()
		await expect(bad).rejects.toThrow('bad projection')
		expect(await good).toBe(1)
	})
})

describe('createResourcePool', () => {
	it('chooses expiry once from the first loader and only for retained results', async () => {
		let now = 0
		const pool = createResourcePool<string, number>({
			cache: { maxEntries: 2, now: () => now },
			retain: (value) => value > 0,
		})
		const ttlMs = vi.fn((value: number) => value * 2)
		const gate = deferred<number>()
		const first = pool.load('repo', () => gate.promise, { ttlMs })
		const joined = pool.load('repo', async () => 99, { ttlMs: 100 })
		now = 5
		gate.resolve(3)
		expect(await Promise.all([first, joined])).toEqual([3, 3])
		now = 10
		expect(await pool.load('repo', async () => 1, { ttlMs })).toBe(3)
		now = 11
		expect(pool.get('repo')).toBeUndefined()
		expect(await pool.load('repo', async () => 0, { ttlMs })).toBe(0)
		expect(ttlMs).toHaveBeenCalledExactlyOnceWith(3)
		await expect(pool.load('repo', async () => 1, { ttlMs: () => Number.NaN })).rejects.toThrow(
			/ttlMs/,
		)
		expect(pool.pending).toBe(0)
		expect(pool.size).toBe(0)
		await pool.load('repo', async () => 3, {
			ttlMs: () => {
				pool.clear()
				return 1
			},
		})
		expect(pool.size).toBe(0)
	})

	it('isolates cancellation, retains a successful value and ages it from completion', async () => {
		let now = 0
		const pool = createResourcePool<string, number>({ cache: { maxEntries: 1, now: () => now } })
		const gate = deferred<number>()
		const first = new AbortController()
		const load = vi.fn(() => gate.promise)
		const a = pool.load('same', load, { signal: first.signal, ttlMs: 5 })
		const b = pool.load('same', load)
		const reason = new Error('first left')
		first.abort(reason)
		await expect(a).rejects.toBe(reason)
		expect(pool.isLoading('same')).toBe(true)
		now = 20
		gate.resolve(0)
		expect(await b).toBe(0)
		expect(await pool.load('same', load)).toBe(0)
		expect(load).toHaveBeenCalledTimes(1)
		expect(pool.pending).toBe(0)
		now = 25
		expect(pool.get('same')).toBeUndefined()
		expect(pool.size).toBe(0)
	})

	it('detaches a revoked scope and prevents late publication over a fresh load', async () => {
		const pool = createResourcePool<string, number>({ cache: { maxEntries: 2 } })
		const gate = deferred<number>()
		await pool.load('b', async () => 3)
		const old = pool.load('a', () => gate.promise)
		pool.invalidate((key) => key === 'a')
		expect(await pool.load('a', async () => 2)).toBe(2)
		gate.resolve(1)
		expect(await old).toBe(1)
		expect(pool.get('a')).toBe(2)
		expect(pool.get('b')).toBe(3)
		pool.invalidate((key) => key === 'a')
		expect(pool.size).toBe(1)
		expect(pool.get('a')).toBeUndefined()
	})

	it('cancels in-flight work at clear and allows an abort listener to repopulate a fresh scope', async () => {
		const pool = createResourcePool<string, number>({ cache: { maxEntries: 2 } })
		const gate = deferred<number>()
		const begun = pool.load('a', (signal) => {
			signal.addEventListener('abort', () => {
				void pool.load('a', async () => 2)
			})
			return gate.promise
		})
		pool.clear()
		await expect(begun).rejects.toMatchObject({ name: 'AbortError' })
		gate.resolve(1)
		await gate.promise
		expect(pool.get('a')).toBe(2)
		expect(pool.pending).toBe(0)
	})

	it('skips missing and refused results, releases failures and stays idle when aborted', async () => {
		const pool = createResourcePool<string, number | undefined>({
			cache: { maxEntries: 2 },
			retain: (value) => value !== -1,
		})
		const failed = vi.fn(async () => {
			throw new Error('failed')
		})
		const abortedReason = new Error('already aborted')
		await expect(pool.load('k', failed, { signal: AbortSignal.abort(abortedReason) })).rejects.toBe(
			abortedReason,
		)
		expect(failed).not.toHaveBeenCalled()
		await expect(pool.load('k', failed)).rejects.toThrow('failed')
		expect(await pool.load('k', async () => -1)).toBe(-1)
		expect(await pool.load('k', async () => undefined)).toBeUndefined()
		expect(pool.size).toBe(0)
		expect(pool.pending).toBe(0)
		expect(() => pool.load('k', failed, { ttlMs: -1 })).toThrow(RangeError)
		expect(() => pool.load('k', failed, { timeoutMs: Infinity })).toThrow(RangeError)
		expect(await pool.load('k', async () => 1)).toBe(1)
		expect(pool.size).toBe(1)
	})

	it('rejects on timeout without timeoutValue, resolves explicit timeoutValue, and supports Symbol.dispose', async () => {
		const pool = createResourcePool<string, number>({ cache: { maxEntries: 2 } })
		const slow = deferred<number>()
		const first = pool.load('a', () => slow.promise, { timeoutMs: 10 })
		const joined = pool.load('a', async () => 99)
		const settled = await Promise.allSettled([first, joined])
		for (const item of settled) {
			expect(item.status).toBe('rejected')
			const reason = item.status === 'rejected' ? item.reason : undefined
			expect(reason).toBeInstanceOf(DOMException)
			expect(reason).toMatchObject({ name: 'TimeoutError' })
		}
		expect(pool.pending).toBe(0)
		expect(pool.size).toBe(0)
		slow.resolve(1)
		await slow.promise

		const slowFallback = deferred<number>()
		expect(
			await pool.load('b', () => slowFallback.promise, { timeoutMs: 10, timeoutValue: 0 }),
		).toBe(0)
		expect(pool.size).toBe(0)
		slowFallback.resolve(1)
		await slowFallback.promise

		const disposeGate = deferred<number>()
		let pendingLoad!: Promise<number>
		let leakedPool!: ReturnType<typeof createResourcePool<string, number>>
		{
			using scoped = createResourcePool<string, number>({ cache: { maxEntries: 2 } })
			leakedPool = scoped
			expect(await scoped.load('cached', async () => 10)).toBe(10)
			expect(scoped.size).toBe(1)
			pendingLoad = scoped.load('inflight', () => disposeGate.promise)
		}
		await expect(pendingLoad).rejects.toMatchObject({ name: 'AbortError' })
		expect(leakedPool.size).toBe(0)
		expect(leakedPool.pending).toBe(0)
		disposeGate.resolve(20)
		await disposeGate.promise
	})

	it('does not retain results without an explicit cache', async () => {
		const pool = createResourcePool<string, number>()
		expect(await pool.load('k', async () => 1)).toBe(1)
		expect(await pool.load('k', async () => 2)).toBe(2)
		expect(pool.size).toBe(0)
	})
})
