import { Eventure, PASS } from 'eventure'
// tests/fire.test.ts
import { beforeEach, describe, expect, it } from 'vitest'

import { silentLogger } from './testUtils'

export interface Events {
	ev: [string]
}

it('yields only invoked listeners, preserving void, PASS and predicate errors', async () => {
	const emitter = new Eventure<Events>({ logger: silentLogger })
	const skip = () => {
		throw new Error('guarded out')
	}
	const empty = () => undefined
	const pass = () => PASS
	const failure = new Error('bad predicate')
	emitter.when('ev', () => false).on(skip)
	emitter.when('ev', () => true).on(empty)
	emitter
		.when('ev', () => {
			throw failure
		})
		.on(skip)
	emitter.on('ev', pass)
	const expected = [
		{ type: 'success', fn: empty, result: undefined },
		{ type: 'error', fn: skip, error: failure },
		{ type: 'success', fn: pass, result: PASS },
	]
	expect([...emitter.fire('ev', 'x')]).toStrictEqual(expected)
	const records = []
	for await (const record of emitter.fireAsync('ev', 'x')) records.push(record)
	expect(records).toStrictEqual(expected)
})

describe('Eventure.fire (sync generator)', () => {
	let emitter: Eventure<Events>
	beforeEach(() => {
		emitter = new Eventure({ logger: silentLogger })
	})

	it('yields success/error records for sync listeners', () => {
		const okFn = (s: string) => s + '!'
		const errFn = (s: string) => {
			throw new Error('fail')
		}

		emitter.on('ev', okFn)
		emitter.on('ev', errFn)

		const gen = emitter.fire('ev', 'hi')
		const results = Array.from(gen)

		expect(results).toHaveLength(2)

		// 第一个 listener 成功
		expect(results[0]).toMatchObject({
			type: 'success',
			result: 'hi!',
		})

		expect(results[0]?.fn).toBe(okFn)

		// 第二个 listener 抛错
		const second = results[1]
		expect(second?.type).toBe('error')
		if (!second || second.type !== 'error') throw new Error('Expected error record')
		expect(second.fn).toBe(errFn)
		expect(second.error).toBeInstanceOf(Error)
		expect((second.error as Error).message).toBe('fail')
	})

	it('yields async records for native async listeners', async () => {
		const asyncFn = async (s: string) => s.toUpperCase()
		emitter.on('ev', asyncFn)

		const gen = emitter.fire('ev', 'ok')
		const rec = gen.next().value
		if (!rec) throw new Error('Expected a record')

		expect(rec.type).toBe('async')
		expect(rec.fn).toBe(asyncFn)
		await expect(rec.promise).resolves.toBe('OK')
	})

	it('exposes async throw as a rejected async record promise', async () => {
		const boomFn = async (s: string) => {
			throw new Error('boom')
		}
		emitter.on('ev', boomFn)

		const gen = emitter.fire('ev', 'x')
		const rec = gen.next().value
		if (!rec) throw new Error('Expected a record')

		expect(rec.type).toBe('async')
		await expect(rec.promise).rejects.toThrow('boom')
	})

	it('treats promise-returning listeners as async records', async () => {
		const promiseFn = (s: string) => Promise.resolve().then(() => `${s}!`)
		emitter.on('ev', promiseFn)

		const rec = emitter.fire('ev', 'yo').next().value
		if (!rec) throw new Error('Expected a record')
		expect(rec.type).toBe('async')
		await expect(rec.promise).resolves.toBe('yo!')
	})

	it.each(['none', 'all'] as const)(
		'adopts a thenable once in %s mode',
		async (captureRejections) => {
			const events = new Eventure<{ ready: () => unknown }>({
				captureRejections,
				logger: silentLogger,
			})
			let reads = 0
			let invoked = false
			const thenable = {
				get then() {
					if (++reads !== 1) throw new Error('then read twice')
					return function (this: unknown, resolve: (value: string) => void) {
						expect(this).toBe(thenable)
						invoked = true
						resolve('ready')
					}
				},
				get catch() {
					throw new Error('unexpected catch lookup')
				},
			}
			events.on('ready', () => thenable)
			const record = events.fire('ready').next().value
			expect(invoked).toBe(false)
			if (!record || record.type !== 'async') throw new Error('Expected an async record')
			await expect(record.promise).resolves.toBe('ready')
			expect(reads).toBe(1)
		},
	)

	it.each(['none', 'all'] as const)(
		'reports a throwing then getter in %s mode',
		(captureRejections) => {
			const events = new Eventure<{ ready: () => unknown }>({
				captureRejections,
				logger: silentLogger,
			})
			const error = new Error('unavailable')
			const listener = () => ({
				get then() {
					throw error
				},
			})
			events.on('ready', listener)
			expect([...events.fire('ready')]).toStrictEqual([{ type: 'error', fn: listener, error }])
		},
	)

	it('leaves an ordinary result synchronous without inspecting its prototype', () => {
		const value = new Proxy(
			{},
			{
				getPrototypeOf() {
					throw new Error('opaque prototype')
				},
			},
		)
		const listener = () => value
		emitter.on('ev', listener)
		const record = emitter.fire('ev', 'value').next().value
		if (!record || record.type !== 'success') throw new Error('Expected a synchronous record')
		expect(record.result).toBe(value)
	})

	it('adopts a proxied native then as an async rejection and preserves subclass resolution', async () => {
		let reads = 0
		const proxy = new Proxy(Promise.resolve(1), {
			get(target, key, receiver) {
				if (key === 'then') reads++
				return Reflect.get(target, key, receiver)
			},
		})
		class AsyncValue extends Promise<number> {}
		emitter.on('ev', () => proxy)
		emitter.on('ev', () => new AsyncValue((resolve) => resolve(2)))
		const [invalid, valid] = emitter.fire('ev', 'value')
		if (invalid?.type !== 'async' || valid?.type !== 'async')
			throw new Error('Expected async records')
		await expect(invalid.promise).rejects.toBeInstanceOf(TypeError)
		await expect(valid.promise).resolves.toBe(2)
		expect(reads).toBe(1)
	})

	it('exposes promise rejection via the async record promise', async () => {
		const promiseFn = (s: string) =>
			Promise.resolve().then(() => {
				throw new Error(`bad:${s}`)
			})
		emitter.on('ev', promiseFn)

		const rec = emitter.fire('ev', 'err').next().value
		if (!rec) throw new Error('Expected a record')
		expect(rec.type).toBe('async')
		await expect(rec.promise).rejects.toThrow('bad:err')
	})
})

describe('Eventure.fireAsync (AsyncGenerator)', () => {
	let emitter: Eventure<Events>
	beforeEach(() => {
		emitter = new Eventure({ logger: silentLogger })
	})

	it('awaits each listener and yields success/error records', async () => {
		const syncFn = (s: string) => s + '?'
		const throwFn = (s: string) => {
			throw new Error('oops')
		}
		const asyncOk = async (s: string) => s.repeat(2)
		const asyncErr = async (s: string) => new Error('bad result')
		const asyncThrow = async () => {
			throw new Error('bad throw')
		}

		emitter.on('ev', syncFn)
		emitter.on('ev', throwFn)
		emitter.on('ev', asyncOk)
		emitter.on('ev', asyncErr)
		emitter.on('ev', asyncThrow)

		const results: any[] = []
		for await (const r of emitter.fireAsync('ev', 'a')) {
			results.push(r)
		}

		expect(results).toHaveLength(5)

		// sync 成功
		expect(results[0]).toEqual({
			type: 'success',
			fn: syncFn,
			result: 'a?',
		})

		// sync 抛错
		expect(results[1].type).toBe('error')
		expect(results[1].fn).toBe(throwFn)
		expect(results[1].error).toBeInstanceOf(Error)
		expect((results[1].error as Error).message).toBe('oops')

		expect(results[2].type).toBe('success')
		expect(results[2].fn).toBe(asyncOk)
		expect(results[2].result).toBe('aa')

		expect(results[3].type).toBe('success')
		expect(results[3].fn).toBe(asyncErr)
		expect(results[3].result).toBeInstanceOf(Error)
		expect((results[3].result as Error).message).toBe('bad result')

		expect(results[4].type).toBe('error')
		expect(results[4].fn).toBe(asyncThrow)
		expect(results[4].error).toBeInstanceOf(Error)
		expect((results[4].error as Error).message).toBe('bad throw')
	})

	it('supports early termination (return/break) without invoking later listeners', async () => {
		let count = 0
		emitter.on('ev', () => {
			count++
			return 'x'
		})
		emitter.on('ev', () => {
			count++
			throw new Error('stop')
		})
		emitter.on('ev', () => {
			count++
			return 'y'
		})

		const iter = emitter.fireAsync('ev', '')
		const first = await iter.next()
		expect(first.value.type).toBe('success')
		const second = await iter.next()
		expect(second.value.type).toBe('error')

		// 提前终止
		await iter.return?.(undefined)
		expect(count).toBe(2)
	})

	it('turns promise rejection into an error record', async () => {
		const promiseFn = (_s: string) =>
			Promise.resolve().then(() => {
				throw new Error('reject:' + _s)
			})
		emitter.on('ev', promiseFn)

		const iter = emitter.fireAsync('ev', 'NOPE')
		const first = await iter.next()
		expect(first.value.type).toBe('error')
		expect(first.value.error).toBeInstanceOf(Error)
		expect((first.value.error as Error).message).toBe('reject:NOPE')
	})
})
