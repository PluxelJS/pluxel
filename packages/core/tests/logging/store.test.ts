import { RuntimeLogStore } from '@pluxel/core/logging'
import { expect, it, vi } from 'vitest'

it('defers stream identity to the first reader and preserves it across resets', () => {
	const randomUUID = vi.spyOn(crypto, 'randomUUID')
	try {
		const store = new RuntimeLogStore({ streamId: 'worker' })
		store.append([{ ts: 1, level: 'info', category: ['test'], msg: 'starting' }])
		store.reset()
		expect(randomUUID).not.toHaveBeenCalled()
		const { bootId } = store.meta()
		expect(bootId).toBeTruthy()
		const listener = vi.fn()
		const unsubscribe = store.subscribe(listener)
		store.reset()
		unsubscribe()
		expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'reset', bootId }))
		expect(store.bootId).toBe(bootId)
		expect(randomUUID).toHaveBeenCalledOnce()
	} finally {
		randomUUID.mockRestore()
	}
})

const selected = {
	definition: {
		entry: { kind: 'package-root', packageName: '@test/selected' },
		exportName: 'Plugin',
	},
	variant: 'default',
} as const

it('pages a filtered log through the retention window using the scanned stream cursor', () => {
	const store = new RuntimeLogStore({ streamId: 'test', windowLines: 1_400, epoch: 1 })
	store.append(
		Array.from({ length: 2_000 }, (_, index) => {
			const seq = index + 1
			return {
				ts: 1_700_000_000_000 + seq,
				level: 'info' as const,
				category: ['pluxel'],
				msg: `record ${seq}`,
				plugin: [1_701, 1_903, 2_000].includes(seq) ? selected : undefined,
			}
		}),
	)

	expect(store.range({ epoch: 1, fromSeq: '600', limit: 2 })).toMatchObject({
		ok: false,
		code: 'from_too_old',
		headSeq: '601',
		tailSeq: '2000',
	})
	const first = store.range({
		epoch: 1,
		fromSeq: '601',
		limit: 2,
		filter: { plugin: selected },
	})
	if (!first.ok) throw new Error('Expected the retained log to be readable')
	expect(first.lines.map((line) => line.seq)).toEqual(['1701', '1903'])
	expect(first.nextSeq).toBe('1904')

	const second = store.range({
		epoch: 1,
		fromSeq: first.nextSeq,
		limit: 2,
		filter: { plugin: selected },
	})
	expect(second).toMatchObject({ ok: true, lines: [{ seq: '2000' }], nextSeq: '2001' })
	expect(store.range({ epoch: 1, fromSeq: '2001', limit: 2 })).toMatchObject({
		ok: true,
		lines: [],
		nextSeq: '2001',
	})
	expect(store.tailWindow(2).map((line) => line.seq)).toEqual(['1999', '2000'])
})

it('reads the latest matching lines even with several newer chunks from other nodes', () => {
	const store = new RuntimeLogStore({ streamId: 'test', windowLines: 5_000, epoch: 1 })
	store.append(
		Array.from({ length: 5_002 }, (_, index) => ({
			ts: index,
			level: 'info',
			category: ['pluxel'],
			msg: 'record',
			...([1_499, 1_800, 2_000].includes(index + 1) ? { plugin: selected } : {}),
		})),
	)
	expect(store.range({ epoch: 1, limit: 2, filter: { plugin: selected } })).toMatchObject({
		ok: true,
		fromSeq: '1800',
		nextSeq: '5003',
		lines: [{ seq: '1800' }, { seq: '2000' }],
	})
})
