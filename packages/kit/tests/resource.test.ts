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
		const dropped = request.join(stop.signal)
		const keys: boolean[] = []
		const borrow = () =>
			request.join(undefined, (value, last) => {
				keys.push(last)
				return last ? value : value.slice()
			})
		const left = borrow()
		const right = borrow()
		stop.abort()
		expect(await dropped).toBeUndefined()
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
		expect(await result).toBeUndefined()
		await late.promise
		expect(calls).toEqual(['cancelled', 'abort'])
	})

	it('reports the deadline to all readers, including noncooperative operations', async () => {
		const late = deferred<number>()
		const settle = vi.fn<(outcome: RequestOutcome<number>) => void>()
		const request = new SharedRequest(() => late.promise, {
			timeoutMs: 10,
			timeoutValue: -1,
			settle,
		})
		expect(await Promise.all([request.join(), request.join()])).toEqual([-1, -1])
		late.resolve(2)
		await late.promise
		expect(settle).toHaveBeenCalledExactlyOnceWith({ state: 'timeout' })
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
		first.abort()
		expect(await a).toBeUndefined()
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
		expect(await begun).toBeUndefined()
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
		expect(await pool.load('k', failed, { signal: AbortSignal.abort() })).toBeUndefined()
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

	it('does not retain results without an explicit cache', async () => {
		const pool = createResourcePool<string, number>()
		expect(await pool.load('k', async () => 1)).toBe(1)
		expect(await pool.load('k', async () => 2)).toBe(2)
		expect(pool.size).toBe(0)
	})
})
