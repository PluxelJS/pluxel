import { expect, it, vi } from 'vitest'
import { Eventure, EvtChannel, observeSubscriptionEnd } from '../src'
import { silentLogger } from './testUtils'

it('releases the removed occurrence of a duplicate listener', () => {
	const events = new Eventure<{ change: [value: string] }>()
	const listener = vi.fn()
	const first = Object.freeze(events.on('change', listener))
	const second = Object.freeze(events.on('change', listener))
	const firstEnded = vi.fn()
	const secondEnded = vi.fn()
	observeSubscriptionEnd(first, firstEnded)
	observeSubscriptionEnd(second, secondEnded)

	second()
	second()
	expect(secondEnded).toHaveBeenCalledTimes(1)
	expect(firstEnded).not.toHaveBeenCalled()
	expect(events.listeners('change')).toEqual([listener])
	expect(events.off('change', listener)).toBe(true)
	expect(firstEnded).toHaveBeenCalledTimes(1)
	expect(events.emit('change', 'removed')).toBe(0)
})

it('keeps numeric and string event names distinct through dispatch and cleanup', () => {
	const events = new Eventure<Record<string | number, []>>()
	const numeric = vi.fn()
	const text = vi.fn()
	const off = events.on(1, numeric)
	events.on('1', text)
	expect(events.events()).toEqual([1, '1'])
	expect(events.emit(1)).toBe(1)
	expect(numeric).toHaveBeenCalledOnce()
	expect(text).not.toHaveBeenCalled()

	events.clear('1')
	expect(events.events()).toEqual([1])
	expect(events.count(1)).toBe(1)
	off()
	expect(events.events()).toEqual([])
})

it('ends both selected and global clears without touching subsequent registrations', () => {
	const other = Symbol('other')
	const events = new Eventure<{ change: []; [other]: [] }>()
	const listener = vi.fn()
	const signal = new AbortController()
	const removeAbort = vi.spyOn(signal.signal, 'removeEventListener')
	const old = events.on('change', listener, { signal: signal.signal })
	const otherEnded = vi.fn()
	observeSubscriptionEnd(events.on(other, listener), otherEnded)
	events.clear('change')
	const oldEnded = vi.fn()
	observeSubscriptionEnd(old, oldEnded)
	expect(oldEnded).toHaveBeenCalledTimes(1)
	expect(removeAbort).toHaveBeenCalledWith('abort', old)
	expect(otherEnded).not.toHaveBeenCalled()

	events.on('change', listener)
	old()
	signal.abort()
	expect(events.count('change')).toBe(1)
	events.clear()
	expect(otherEnded).toHaveBeenCalledTimes(1)
	expect(events.events()).toEqual([])
})

it('cancels a waiter when its registration is removed and releases its owner once', async () => {
	const channel = new EvtChannel<[number]>()
	const waited = channel.waitFor()
	const ended = vi.fn()
	observeSubscriptionEnd(waited.cancel, ended)
	channel.clear()
	await expect(waited).rejects.toThrow('cancelled')
	waited.cancel()
	expect(ended).toHaveBeenCalledTimes(1)

	const events = new Eventure<{ first: []; second: [] }>()
	const first = events.waitFor('first')
	const keep = events.waitFor('second')
	events.clear('first')
	await expect(first).rejects.toThrow("waitFor 'first' cancelled")
	expect(events.count('second')).toBe(1)
	events.clear()
	await expect(keep).rejects.toThrow("waitFor 'second' cancelled")

	const removed = channel.waitFor()
	expect(channel.off(channel.listeners()[0]!)).toBe(true)
	await expect(removed).rejects.toThrow('cancelled')

	const controller = new AbortController()
	const active = channel.waitFor({ signal: controller.signal, timeout: 1000 })
	controller.abort()
	await expect(active).rejects.toThrow('aborted')
	expect(channel.count()).toBe(0)

	const aborted = channel.waitFor({ signal: AbortSignal.abort() })
	const abortedEnded = vi.fn()
	observeSubscriptionEnd(aborted.cancel, abortedEnded)
	await expect(aborted).rejects.toThrow('aborted')
	expect(abortedEnded).toHaveBeenCalledTimes(1)
})

it('finishes every detached subscription even if a cleanup throws', async () => {
	const events = new Eventure<{ first: []; next: [] }>()
	const first = events.on('first', () => {})
	const error = new Error('cleanup failed')
	observeSubscriptionEnd(first, () => {
		throw error
	})
	const ended = vi.fn()
	observeSubscriptionEnd(first, ended)
	const sameKey = events.waitFor('first')
	const nextKey = events.waitFor('next')

	expect(() => events.clear()).toThrow(error)
	expect(ended).toHaveBeenCalledOnce()
	await expect(sameKey).rejects.toThrow('cancelled')
	await expect(nextKey).rejects.toThrow('cancelled')
	expect(events.events()).toEqual([])
})

it('settles the waiter before reporting an observer error to the emitter', async () => {
	const channel = new EvtChannel<[number]>({ errorPolicy: 'throw' })
	const waiting = channel.waitFor()
	const error = new Error('cleanup failed')
	observeSubscriptionEnd(waiting.cancel, () => {
		throw error
	})
	expect(() => channel.emit(17)).toThrow(error)
	await expect(waiting).resolves.toEqual([17])
	expect(channel.count()).toBe(0)
})

it('releases limited listeners even if the registration warning emits synchronously', async () => {
	const events = new Eventure<{ change: [number] }>({
		logger: {
			...silentLogger,
			warn: () => {
				events.emit('change', 1)
			},
		},
	})
	const channel = new EvtChannel<[number]>({
		logger: {
			...silentLogger,
			warn: () => {
				channel.emit(1)
			},
		},
	})
	events.maxListeners = 1
	channel.maxListeners = 1
	const listener = vi.fn()
	events.on('change', listener)
	channel.on(listener)
	const broadcastEnded = vi.fn()
	const channelEnded = vi.fn()
	observeSubscriptionEnd(events.once('change', listener), broadcastEnded)
	observeSubscriptionEnd(channel.once(listener), channelEnded)
	expect(broadcastEnded).toHaveBeenCalledTimes(1)
	expect(channelEnded).toHaveBeenCalledTimes(1)
	await expect(events.waitFor('change')).resolves.toEqual([1])
	await expect(channel.waitFor()).resolves.toEqual([1])
	expect(events.listeners('change')).toEqual([listener])
	expect(channel.listeners()).toEqual([listener])
})

it('undoes a registration when its warning throws', () => {
	const error = new Error('warning failed')
	const channel = new EvtChannel<[]>({
		logger: {
			...silentLogger,
			warn: () => {
				throw error
			},
		},
	})
	channel.maxListeners = 1
	const listener = vi.fn()
	channel.on(listener)
	const signal = new AbortController()
	const removeAbort = vi.spyOn(signal.signal, 'removeEventListener')
	expect(() => channel.on(() => {}, { signal: signal.signal })).toThrow(error)
	expect(removeAbort).toHaveBeenCalledTimes(1)
	expect(channel.listeners()).toEqual([listener])
})

it('invokes plain listeners without exposing the live storage as their receiver', () => {
	const events = new Eventure<{ item: number[] }>()
	const channel = new EvtChannel<number[]>()
	const receivers: unknown[] = []
	function inspect(this: unknown) {
		receivers.push(this)
	}
	events.on('item', inspect)
	channel.on(inspect)
	for (let arity = 0; arity <= 5; arity++) {
		const args = Array<number>(arity).fill(1)
		events.emit('item', ...args)
		channel.emit(...args)
	}
	expect(receivers).toEqual(Array<undefined>(12).fill(undefined))
})
