import { chainFrom, Eventure, EvtChannel, PASS, type ChainResult } from 'eventure'
import { expect, expectTypeOf, it, vi } from 'vitest'

type Route = (input: string) => string | void | typeof PASS | Promise<string | void | typeof PASS>

function deferredPass() {
	let resolve!: (value: typeof PASS) => void
	const promise = new Promise<typeof PASS>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

it('short-circuits synchronously on void and reports the original listener', () => {
	const channel = new EvtChannel<Route>()
	channel.when(() => false).on(() => 'skipped')
	channel.on(() => PASS)
	const consume = () => {}
	channel.when(() => true).once(consume)
	expect(channel.chain('x')).toEqual({ handled: true, value: undefined, fn: consume })
	expect(channel.chain('x')).toEqual({ handled: false })
})

it('continues the same snapshot after async PASS, including later async listeners', async () => {
	const events = new Eventure<{ route: Route; connected: [] }>()
	const pending = deferredPass()
	events.once('route', () => pending.promise)
	events.on('route', () => Promise.resolve(PASS))
	events.on('route', () => PASS)
	const consume: Route = (value) => Promise.resolve(value)
	const off = events.on('route', consume)
	const later = vi.fn(() => 'late')
	const snapshot = events.listeners('route')
	const first = chainFrom(snapshot, 'x')
	expect(first).toBeInstanceOf(Promise)
	expectTypeOf(first).toEqualTypeOf<ChainResult<Route> | Promise<ChainResult<Route>>>()
	off()
	events.on('route', later)
	pending.resolve(PASS)
	await expect(first).resolves.toEqual({ handled: true, value: 'x', fn: consume })
	expect(later).not.toHaveBeenCalled()
	await expect(events.chain('route', 'x')).resolves.toEqual({
		handled: true,
		value: 'late',
		fn: later,
	})
})

it('lets reached waiters observe matches without claiming or adding a void result', async () => {
	const channel = new EvtChannel<Route>()
	const waiting = channel.waitFor({ filter: (value) => value === 'yes' })
	const listener = Object.freeze(channel.listeners()[0]!)
	expect(listener('no')).toBeUndefined()
	const claim: Route = (value) => value
	channel.on(claim)
	expect(channel.chain('no')).toEqual({ handled: true, value: 'no', fn: claim })
	expect(channel.chain('yes')).toEqual({ handled: true, value: 'yes', fn: claim })
	await expect(waiting).resolves.toEqual(['yes'])
	const next = channel.waitFor()
	await expect(channel.emitAll('broadcast')).resolves.toEqual(['broadcast'])
	await expect(next).resolves.toEqual(['broadcast'])
})

it('consumes finite invocations before calling the listener, even if it later passes', async () => {
	const channel = new EvtChannel<Route>()
	const pending = deferredPass()
	const listener = vi.fn(() => pending.promise)
	channel.when((input) => input === 'go').once(listener)
	const snapshot = channel.listeners()
	expect(channel.chain('no')).toEqual({ handled: false })
	const first = channel.chain('go')
	expect(chainFrom(snapshot, 'go')).toEqual({ handled: false })
	expect(channel.count()).toBe(0)
	pending.resolve(PASS)
	await expect(first).resolves.toEqual({ handled: false })
	expect(listener).toHaveBeenCalledTimes(1)
})

it('propagates throws and captured rejections and accepts a returned Error as data', async () => {
	const channel = new EvtChannel<() => Error | typeof PASS | Promise<never>>({
		errorPolicy: 'silent',
		captureRejections: 'all',
	})
	const error = new Error('route failed')
	channel.once(() => {
		throw error
	})
	channel.once(async () => {
		throw error
	})
	channel.on(() => error)
	expect(() => channel.chain()).toThrow(error)
	await expect(channel.chain()).rejects.toBe(error)
	expect(channel.chain()).toMatchObject({ handled: true, value: error })
})

it('adopts a handler’s thenable on its first then read in chain and broadcast dispatch', async () => {
	const channel = new EvtChannel<() => unknown>()
	let reads = 0
	const pass = () => {
		let available = true
		return {
			get then() {
				reads++
				if (!available) throw new Error('then read twice')
				available = false
				return (resolve: (value: typeof PASS) => void) => resolve(PASS)
			},
		}
	}
	channel.on(pass)
	const winner = () => 'accepted'
	channel.on(winner)
	expect(await channel.chain()).toEqual({ handled: true, value: 'accepted', fn: winner })
	await expect(channel.emitAll()).resolves.toEqual([PASS, 'accepted'])
	await expect(channel.emitSettled()).resolves.toEqual([
		{ fn: pass, status: 'fulfilled', value: PASS },
		{ fn: winner, status: 'fulfilled', value: 'accepted' },
	])
	expect(reads).toBe(3)
})
