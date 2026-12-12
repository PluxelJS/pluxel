import { setTimeout as nativeDelay } from 'node:timers/promises'
import {
	commands,
	Commands,
	defineCommandSpec,
	definePluginCommands,
	type HostCommandCallOptions,
} from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import { Result } from '@pluxel/core/better-result'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { createPermContext, permContext, PermissionEngineError } from '@pluxel/services/permissions'
import { describe, expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

describe('Commands + Permissions permContext bridge', () => {
	it('composes the original identity signal, caller cancellation and deadline for the handler', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let entered = 0
		let handlerSignal: AbortSignal | undefined
		const started = Promise.withResolvers<void>()

		@Plugin()
		class WaitingCommand extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(defs.permission.wait, async (_input, { signal, caller }) => {
						entered++
						handlerSignal = signal
						expect(caller.signal).toBe(signal)
						started.resolve()
						await nativeDelay(30_000, undefined, { signal })
						return Result.ok(null)
					})
			}
		}
		const defs = definePluginCommands(WaitingCommand, {
			permission: {
				wait: defineCommandSpec({
					description: 'Hold an admitted call until its permission context is cancelled.',
					input: Type.Object({}),
					output: Type.Null(),
					context: { caller: permContext },
				}),
			},
		})

		lowerTestPlugin(WaitingCommand)
		host.add(WaitingCommand)
		host.start(WaitingCommand)
		await host.commit()
		const directory = host.ctx.service(Commands)
		const forSignal = (signal?: AbortSignal, run?: HostCommandCallOptions) =>
			directory.execute(
				defs.permission.wait,
				{},
				{
					...run,
					context: [permContext.of(createPermContext('discord:42', { signal }))],
				},
			)
		await expect(forSignal(AbortSignal.abort(null))).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'AbortedError', cause: null },
		})
		expect(entered).toBe(0)

		const caller = new AbortController()
		const identity = new AbortController()
		const reason = new PermissionEngineError({
			reason: 'not_ready',
			message: 'original caller cancellation reason',
		})
		const pending = forSignal(identity.signal, { signal: caller.signal })
		await started.promise

		caller.abort(reason)
		const cancelled = await pending
		expect(cancelled).toMatchObject({
			status: 'error',
			error: { _tag: 'AbortedError' },
		})
		expect(cancelled.isErr() && cancelled.error.cause).toBe(reason)
		expect(handlerSignal?.reason).toBe(reason)
		expect(identity.signal.aborted).toBe(false)

		const nanCaller = new AbortController()
		const nanPending = forSignal(nanCaller.signal)
		await Promise.resolve()
		nanCaller.abort(Number.NaN)
		const nanResult = await nanPending
		expect(nanResult.isErr() && nanResult.error._tag).toBe('AbortedError')
		expect(nanResult.isErr() && Object.is(nanResult.error.cause, Number.NaN)).toBe(true)

		vi.useFakeTimers()
		try {
			const expired = forSignal(undefined, { deadlineMs: Date.now() + 30 })
			expect(entered).toBe(3)

			await vi.advanceTimersByTimeAsync(30)
			await expect(expired).resolves.toMatchObject({
				status: 'error',
				error: { _tag: 'TimeoutError', cause: expect.any(Error) },
			})
			const expiredSignal = handlerSignal!
			const inherited = await forSignal(expiredSignal)
			expect(inherited).toMatchObject({ status: 'error', error: { _tag: 'TimeoutError' } })
			expect(inherited.isErr() && inherited.error.cause).toBe(expiredSignal.reason)
			expect(entered).toBe(3)
		} finally {
			vi.useRealTimers()
		}
	})
})
