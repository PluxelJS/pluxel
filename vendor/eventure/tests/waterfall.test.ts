import { Eventure } from 'eventure'
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest'

import { silentLogger } from './testUtils'

interface NumberPipelineEvents {
	numEvent: (value: number, next: (value: number) => number) => number
}
interface VoidPipelineEvents {
	voidEvent: (text: string, next: (text: string) => void) => void
}

describe('Eventure.waterfall (number pipeline)', () => {
	let emitter: Eventure<NumberPipelineEvents>
	beforeEach(() => {
		emitter = new Eventure({ logger: silentLogger })
	})

	it('runs listeners in order and returns the final value', () => {
		const calls: string[] = []
		emitter.on('numEvent', (v, next) => {
			calls.push('first')
			return next(v + 1)
		})
		emitter.on('numEvent', (v, next) => {
			calls.push('second')
			return next(v * 2)
		})

		const res = emitter.waterfall('numEvent', 5, (v: number) => {
			calls.push('inner')
			return v - 3
		})

		expect(calls).toEqual(['first', 'second', 'inner'])
		expect(res).toEqual({ ok: true, value: 9 }) // (5+1)*2-3 = 9
	})

	it('passes the current arguments over unmatched listeners and preserves onion returns', () => {
		emitter.on('numEvent', (v, next) => next(v + 1) * 2)
		emitter.when('numEvent', (v) => v < 0).once(() => -100)
		emitter.on('numEvent', (v, next) => next(v * 3))
		expect(emitter.waterfall('numEvent', 1, (v) => v + 1)).toEqual({ ok: true, value: 14 })
		expect(emitter.waterfall('numEvent', -2, (v) => v)).toEqual({ ok: false, value: -200 })
	})

	it('runs inner only when there are no listeners', () => {
		const calls: string[] = []
		const res = emitter.waterfall('numEvent', 7, (v: number) => {
			calls.push('inner-only')
			return v * 10
		})

		expect(calls).toEqual(['inner-only'])
		expect(res).toEqual({ ok: true, value: 70 })
	})

	it('marks ok=false when a listener interrupts (does not call next)', () => {
		const calls: string[] = []
		emitter.on('numEvent', (v, next) => {
			calls.push('interrupt')
			return v * 3 // 不调用 next
		})

		const res = emitter.waterfall('numEvent', 2, (v: number) => v - 1)
		expect(calls).toEqual(['interrupt'])
		expect(res).toEqual({ ok: false, value: 6 }) // 2*3 = 6
	})

	it('preserves return values through once listeners', () => {
		emitter.once('numEvent', (value, next) => next(value + 2))

		const res = emitter.waterfall('numEvent', 4, (value: number) => value * 3)
		expect(res).toEqual({ ok: true, value: 18 })
		expect(emitter.count('numEvent')).toBe(0)
	})
})

describe('Eventure.waterfall (void pipeline)', () => {
	let emitter: Eventure<VoidPipelineEvents>
	beforeEach(() => {
		emitter = new Eventure({ logger: silentLogger })
	})

	it('runs listeners in order', () => {
		const calls: string[] = []
		emitter.on('voidEvent', (text, next) => {
			calls.push(`L1:${text}`)
			next(text + ':step1')
		})
		emitter.on('voidEvent', (text, next) => {
			calls.push(`L2:${text}`)
			next(text + ':step2')
		})

		const res = emitter.waterfall('voidEvent', 'start', () => {})
		expect(calls).toEqual(['L1:start', 'L2:start:step1'])
		expect(res).toEqual({ ok: true, value: undefined })
	})

	it('stops and marks ok=false when interrupted', () => {
		const calls: string[] = []
		emitter.on('voidEvent', (text, next) => {
			calls.push(text)
			// 不调用 next
		})
		emitter.on('voidEvent', (_text, next) => {
			calls.push('should-not')
			next(_text)
		})

		const res = emitter.waterfall('voidEvent', 'X', () => {})
		expect(calls).toEqual(['X'])
		expect(res).toEqual({ ok: false, value: undefined })
	})

	it('returns ok=true when there are no listeners', () => {
		const res = emitter.waterfall('voidEvent', 'nothing', () => {})
		expect(res).toEqual({ ok: true, value: undefined })
	})
})

describe('runWaterfall implementation details', () => {
	it('supports 5+ args (fallback apply path)', () => {
		type ManyArgsEvents = {
			ev: (
				a: number,
				b: number,
				c: number,
				d: number,
				e: number,
				next: (a: number, b: number, c: number, d: number, e: number) => number,
			) => number
		}
		const emitter = new Eventure<ManyArgsEvents>({ logger: silentLogger })
		emitter.on('ev', (a, b, c, d, e, next) => next(a + 1, b, c, d, e))
		emitter.on('ev', (a, b, c, d, e, next) => next(a, b + 2, c, d, e))

		const res = emitter.waterfall('ev', 1, 2, 3, 4, 5, (a, b, c, d, e) => {
			return a + b + c + d + e
		})
		expect(res).toEqual({ ok: true, value: 1 + 1 + 2 + 2 + 3 + 4 + 5 })
	})
})

it('passes a function payload to the required terminal', () => {
	type Calculate = (get: () => number, next: (get: () => number) => string | number) => number
	const events = new Eventure<{ calculate: Calculate }>()
	const get = () => 3
	const result = events.waterfall('calculate', get, (read) => String(read()))
	expectTypeOf(result.value).toEqualTypeOf<string | number>()
	expect(result).toEqual({ ok: true, value: '3' })
	events.on('calculate', (read) => read() + 2)
	expect(events.waterfall('calculate', get, (read) => String(read()))).toEqual({
		ok: false,
		value: 5,
	})
})

it('requires a terminal before invoking middleware', () => {
	const events = new Eventure<NumberPipelineEvents>()
	let calls = 0
	events.on('numEvent', () => ++calls)
	// @ts-expect-error A 0.6 waterfall always takes a terminal callback.
	expect(() => events.waterfall('numEvent', 1)).toThrow(TypeError)
	expect(calls).toBe(0)
})

it('propagates original captured failures through next and preserves returned errors as values', async () => {
	type Value = Error | Promise<Error>
	type Pipeline = { run: (next: () => Value) => Value }
	const events = new Eventure<Pipeline>({ captureRejections: 'all', errorPolicy: 'silent' })
	const reason = new Error('listener failed')
	const end = () => new Error('terminal value')
	events.on('run', (next) => next())
	events.once('run', () => {
		throw reason
	})
	events.once('run', async () => {
		throw reason
	})
	events.once('run', () => reason)
	events.once('run', async () => reason)
	expect(() => events.waterfall('run', end)).toThrow(reason)
	await expect(events.waterfall('run', end).value).rejects.toBe(reason)
	expect(events.waterfall('run', end).value).toBe(reason)
	await expect(events.waterfall('run', end).value).resolves.toBe(reason)
})

it('rejects a second next before running the terminal again', () => {
	const events = new Eventure<NumberPipelineEvents>()
	let calls = 0
	events.on('numEvent', (n, next) => {
		next(n)
		return next(n)
	})
	expect(() => events.waterfall('numEvent', 1, () => ++calls)).toThrow(/next\(\)/)
	expect(calls).toBe(1)
})

it('expires next before an async listener can resume dispatch', async () => {
	type Events = { run: (next: () => number) => Promise<number> }
	const events = new Eventure<Events>({ errorPolicy: 'silent' })
	let calls = 0
	events.on('run', async (next) => {
		await Promise.resolve()
		return next()
	})
	const result = events.waterfall('run', () => ++calls)
	expect(result.ok).toBe(false)
	await expect(result.value).rejects.toThrow(/next\(\)/)
	expect(calls).toBe(0)
})

it('expires a saved next when a listener throws, even while its caller handles the failure', () => {
	const events = new Eventure<NumberPipelineEvents>()
	const failure = new Error('broken')
	let saved!: (value: number) => number
	let calls = 0
	events.on('numEvent', (n, next) => {
		expect(() => next(n)).toThrow(failure)
		expect(() => saved(n)).toThrow(/next\(\)/)
		return n
	})
	events.on('numEvent', (_n, next) => {
		saved = next
		throw failure
	})
	expect(events.waterfall('numEvent', 1, () => ++calls)).toEqual({ ok: false, value: 1 })
	expect(calls).toBe(0)
})

it('reads a listener result’s then method only once', async () => {
	let reads = 0
	const promise = Promise.resolve(7)
	const thenable: PromiseLike<number> = {
		get then() {
			if (++reads > 1) throw new Error('then read twice')
			return promise.then.bind(promise)
		},
	}
	type Events = { run: (next: () => PromiseLike<number>) => PromiseLike<number> }
	const events = new Eventure<Events>({ captureRejections: 'none' })
	events.on('run', () => thenable)
	const result = events.waterfall('run', () => Promise.resolve(0))
	expect(await result.value).toBe(7)
	expect(reads).toBe(1)
})
