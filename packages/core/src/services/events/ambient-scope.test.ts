import { expect, it, vi } from 'vitest'
import { createCoreContextHost } from '@pluxel/core/host'

declare module '@pluxel/core' {
	interface Events {
		'test:ambient-scope': (value: number) => string
	}
}

it('keeps the event, ordering, signal and owner through derived ambient scopes', async () => {
	const host = createCoreContextHost()
	const root = host.createRoot()
	const owner = host.createScope(root, 'subscriber')
	const event = 'test:ambient-scope'
	try {
		root.events.bus.on(event, () => 'host')
		const positions = vi.fn<(ctx: { count: number; event: typeof event }) => number>(() => 0)
		const scope = owner.events.bus.at(event, positions).when((value) => value % 2 === 0)
		const controller = new AbortController()
		scope.many(2, () => 'twice')
		scope.at('front').once(() => 'once')
		scope.on(() => 'signal', { signal: controller.signal })
		expect(positions.mock.calls).toEqual([[{ count: 1, event }], [{ count: 3, event }]])
		await expect(root.events.bus.emitAll(event, 1)).resolves.toEqual(['host'])
		await expect(root.events.bus.emitAll(event, 2)).resolves.toEqual([
			'signal',
			'once',
			'twice',
			'host',
		])
		controller.abort()
		await expect(root.events.bus.emitAll(event, 4)).resolves.toEqual(['twice', 'host'])

		scope.on(() => 'owner')
		await owner.effects.dispose()
		expect(() => scope.once(() => 'stale')).toThrow(/disposed/i)
		await expect(root.events.bus.emitAll(event, 6)).resolves.toEqual(['host'])
	} finally {
		await owner.effects.dispose()
		await root.effects.dispose()
	}
})

it('validates explicit channel options before acquiring its plugin logger', async () => {
	const root = createCoreContextHost().createRoot()
	try {
		const logger = vi.spyOn(root.logger, 'with')
		// @ts-expect-error The Context supplies the event logger.
		expect(() => root.events.channel({ logger: console })).toThrow(/logger/)
		// @ts-expect-error Channel options must be a plain configuration object.
		expect(() => root.events.channel([])).toThrow(/plain object/)
		expect(() =>
			root.events.channel(
				Object.defineProperty({}, 'errorPolicy', {
					get: () => 'silent',
				}),
			),
		).toThrow(/data fields/)
		expect(logger).not.toHaveBeenCalled()
	} finally {
		await root.effects.dispose()
	}
})
