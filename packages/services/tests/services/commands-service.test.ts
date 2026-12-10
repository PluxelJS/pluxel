import { setTimeout as nativeDelay } from 'node:timers/promises'
import { RpcStub } from 'capnweb'
import { createCommandEndpoint } from '@pluxel/commands/capnweb'
import {
	commands,
	Commands,
	defineCommandApi,
	defineCallContext,
	defineCommandSpec,
	definePluginCommands,
	type HostCommandCallOptions,
} from '@pluxel/commands/pluxel'
import { createPermContext, permContext, PermissionEngineError } from '@pluxel/services/permissions'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { defineHostService } from '@pluxel/host'
import { Result } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { formatPluginDefinitionReference, parsePluginNodeAddress } from '@pluxel/core'
import { describe, expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

const valueSpec = defineCommandSpec({
	description: 'Read the value owned by the active plugin generation.',
	input: Type.Object({}),
	output: Type.Object({ value: Type.String() }),
})

describe('Commands', () => {
	it('classifies unreadable trusted context and execution faults as InternalCommandError', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		@Plugin()
		class ValueOwner extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(valueDefs.read, () => Result.ok({ value: 'ready' }))
			}
		}
		const valueDefs = definePluginCommands(ValueOwner, { read: valueSpec })
		lowerTestPlugin(ValueOwner)
		host.add(ValueOwner).start(ValueOwner)
		await host.commit()
		const signalError = new Error('signal getter failed')
		const unreadableSignal = Object.defineProperty({}, 'signal', {
			get() {
				throw signalError
			},
		})
		await expect(
			host.ctx.service(Commands).execute(valueDefs.read, {}, unreadableSignal),
		).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'InternalCommandError', cause: signalError },
		})
		await expect(
			host.ctx.service(Commands).execute(valueDefs.read, {}, { signal: {} } as never),
		).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'InternalCommandError', cause: expect.any(TypeError) },
		})

		const spreadError = new Error('context spread failed')
		const unreadableFields = new Proxy(
			{},
			{
				ownKeys() {
					throw spreadError
				},
			},
		)
		await expect(
			host.ctx.service(Commands).execute(valueDefs.read, {}, unreadableFields),
		).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'InternalCommandError', cause: spreadError },
		})
	})

	it('requires trusted context entries and exposes their values under the declared name', async () => {
		const onInvoke = vi.fn()
		await using host = await createServiceInternalTestHarness({
			services: [commands({ onInvoke })],
		})
		let entered = 0
		const fault = new Error('unrelated fault')
		const started = Promise.withResolvers<AbortSignal>()
		const readerKey = defineCallContext<{ id: string; signal?: AbortSignal }>('reports.reader', {
			signal: (value) => value.signal,
			validate(value) {
				if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string')
					throw new TypeError('Expected a report reader')
			},
		})
		@Plugin()
		class CallerCommands extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(defs.report.read, async ({ mode }, ctx) => {
					entered++
					if (mode === 'fault') throw fault
					if (mode === 'wait') {
						started.resolve(ctx.signal)
						await nativeDelay(30_000, undefined, { signal: ctx.signal })
					}
					expect(ctx.get(readerKey)).toBe(ctx.reader)
					return Result.ok(ctx.reader.id)
				})
			}
		}
		const defs = definePluginCommands(CallerCommands, {
			report: {
				read: defineCommandSpec({
					description: 'Identify the reader',
					input: Type.Object({ mode: Type.String() }),
					output: Type.String(),
					context: { reader: readerKey },
				}),
			},
		})
		lowerTestPlugin(CallerCommands)
		host.add(CallerCommands).start(CallerCommands)
		await host.commit()
		const catalog = host.ctx.service(Commands)
		const target = { definition: CallerCommands.address(), name: 'report.read' }
		const reader = { id: 'reader:42' }
		const call = { context: [readerKey.of(reader)] } as const
		expect(() => readerKey.of({ id: 42 } as never)).toThrow(TypeError)
		expect(await catalog.execute(target, { mode: 'read' })).toMatchObject({
			error: { _tag: 'ContextRequiredError', missing: ['reports.reader'] },
		})
		expect(
			await catalog.execute(target, { mode: 'read' }, { context: [{ ...call.context[0] }] }),
		).toMatchObject({ error: { _tag: 'InternalCommandError' } })
		expect(await catalog.execute(target, { mode: 'read', reader: 'other' }, call)).toMatchObject({
			error: { _tag: 'InputValidationError' },
		})
		expect(entered).toBe(0)
		expect(await catalog.execute(defs.report.read, { mode: 'read' }, call)).toEqual(
			Result.ok('reader:42'),
		)
		const finish = onInvoke.mock.lastCall?.[0]
		expect(finish).toMatchObject({ phase: 'finish', outcome: 'ok' })
		expect(finish?.get(readerKey)).toBe(reader)
		expect(await catalog.execute(defs.report.read, { mode: 'fault' }, call)).toMatchObject({
			error: { _tag: 'InternalCommandError', cause: fault },
		})

		const readerLifetime = new AbortController()
		const pending = catalog.execute(
			defs.report.read,
			{ mode: 'wait' },
			{
				context: [readerKey.of({ ...reader, signal: readerLifetime.signal })],
			},
		)
		const signal = await started.promise
		readerLifetime.abort(fault)
		expect(signal.reason).toBe(fault)
		await expect(pending).resolves.toMatchObject({
			error: { _tag: 'AbortedError', cause: fault },
		})
	})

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

	it('aborts and drains owner commands before the plugin stop hook', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		const order: string[] = []
		let started!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))

		@Plugin({ displayName: 'LongCommandOwner' })
		class LongCommandOwner extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(defs.owner.long.run, async (_input, { signal }) => {
					started()
					await new Promise<void>((_resolve, reject) => {
						signal?.addEventListener(
							'abort',
							() => {
								order.push('abort')
								reject(signal.reason)
							},
							{ once: true },
						)
					})
					return Result.ok(null)
				})
				return () => {
					order.push('cleanup')
				}
			}
		}
		const defs = definePluginCommands(LongCommandOwner, {
			owner: {
				long: {
					run: defineCommandSpec({
						description: 'Run until the owner stops.',
						input: Type.Object({}),
						output: Type.Null(),
					}),
				},
			},
		})

		lowerTestPlugin(LongCommandOwner)
		host.add(LongCommandOwner)
		host.cfg(LongCommandOwner).setAutoStart(true)
		host.start(LongCommandOwner)
		await host.commit()
		const pending = host.ctx
			.service(Commands)
			.execute({ definition: LongCommandOwner.address(), name: 'owner.long.run' }, {})
		await didStart
		host.remove(LongCommandOwner)
		await host.commit()

		await expect(pending).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'AbortedError' },
		})
		expect(order).toEqual(['abort', 'cleanup'])
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.long.run'),
		).toBe(false)
		await expect(
			host.ctx.service(Commands).execute(defs.owner.long.run, {}),
		).resolves.toMatchObject({
			error: { _tag: 'CommandNotFoundError' },
		})
	})

	it('selects package subpath addresses on the Script governance entry', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands()],
		})
		const address = {
			definition: {
				entry: { kind: 'package-subpath', packageName: '@example/services', subpath: './plugins' },
				exportName: 'AdminPlugin',
			},
			variant: 'default',
		}
		await using scope = createScriptScope({ ctx: host.ctx })
		await expect(scope.sdk.plugin(parsePluginNodeAddress(address)).status()).resolves.toBeNull()
	})

	it('publishes stable catalog snapshots across command registration and owner removal', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		await host.commit()
		const catalog = host.ctx.service(Commands)
		const initial = catalog.snapshot()
		expect(catalog.snapshot()).toBe(initial)
		expect(catalog.snapshot().descriptors).toEqual([])

		@Plugin({ displayName: 'ObservedCommandOwner' })
		class ObservedCommandOwner extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(defs.owner.observed.get, () => Result.ok({ value: 'observed' }))
			}
		}
		const defs = definePluginCommands(ObservedCommandOwner, {
			owner: { observed: { get: valueSpec } },
		})

		lowerTestPlugin(ObservedCommandOwner)
		host.add(ObservedCommandOwner)
		host.cfg(ObservedCommandOwner).setAutoStart(true)
		host.start(ObservedCommandOwner)
		await host.commit()
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['owner.observed.get'])
		await expect(
			catalog.execute(
				{ definition: ObservedCommandOwner.address(), name: 'owner.observed.get' },
				{},
			),
		).resolves.toEqual(Result.ok({ value: 'observed' }))
		expect(catalog.snapshot().revision).toBe(initial.revision + 1)
		host.remove(ObservedCommandOwner)
		await host.commit()

		expect(catalog.snapshot().descriptors).toEqual([])
		await expect(
			catalog.execute(
				{ definition: ObservedCommandOwner.address(), name: 'owner.observed.get' },
				{},
			),
		).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'CommandNotFoundError' },
		})
		expect(catalog.snapshot().revision).toBe(initial.revision + 2)
	})

	it('admits a staged member only after publication and rejects later registrations', async () => {
		const prepared = Promise.withResolvers<void>()
		const publish = Promise.withResolvers<void>()
		const barrier = defineHostService({
			name: 'PublicationBarrier',
			provides: [],
			lifecycle: () => ({
				async prepareCommit({ started }) {
					if (started.length === 0) return
					prepared.resolve()
					await publish.promise
				},
			}),
		})
		await using host = await createServiceInternalTestHarness({ services: [commands(), barrier] })
		const catalog = host.ctx.service(Commands)
		const initial = catalog.snapshot()
		let withdrawn!: Disposable

		@Plugin()
		class Forecast extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				owned.register(defs.forecast, () => Result.ok({ value: 'sun' }))
				withdrawn = owned.register(defs.withdrawn, () => Result.ok({ value: 'rain' }))
			}
		}
		const defs = definePluginCommands(Forecast, { forecast: valueSpec, withdrawn: valueSpec })
		lowerTestPlugin(Forecast)
		host.add(Forecast).start(Forecast)
		const commit = host.commit()
		const target = { definition: Forecast.address(), name: 'forecast' }
		try {
			await prepared.promise
			expect(catalog.snapshot()).toBe(initial)
			expect(await catalog.execute(target, {})).toMatchObject({
				error: { _tag: 'CommandNotFoundError' },
			})
			withdrawn[Symbol.dispose]()
		} finally {
			publish.resolve()
			await commit
		}
		const snapshot = catalog.snapshot()
		expect(snapshot).toMatchObject({ revision: initial.revision + 1 })
		expect(snapshot.descriptors).toHaveLength(1)
		expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot)
		expect(snapshot.descriptors[0]).toMatchObject({
			name: target.name,
			definition: target.definition,
			outputSchema: { type: 'object' },
		})
		expect(await catalog.execute(defs.forecast, {})).toEqual(Result.ok({ value: 'sun' }))
		expect(await catalog.execute(target, {})).toEqual(Result.ok({ value: 'sun' }))
		expect(await catalog.execute(defs.withdrawn, {})).toMatchObject({
			error: { _tag: 'CommandNotFoundError' },
		})
		expect(() =>
			host
				.require(Forecast)
				.ctx.service(Commands)
				.register(defs.forecast, () => Result.ok({ value: 'late' })),
		).toThrow('init()')
		expect(() => catalog.register(defs.forecast, () => Result.ok({ value: 'root' }))).toThrow(
			'init()',
		)
	})

	it('rejects registrations from non-default nodes and duplicate definitions', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		const catalog = host.ctx.service(Commands)
		let rejection: unknown
		@Plugin({ forkable: true })
		class RegionalForecast extends BasePlugin {
			override init() {
				try {
					this.ctx
						.service(Commands)
						.register(regionalDefs.forecast, () => Result.ok({ value: 'default' }))
				} catch (error) {
					rejection = error
					throw error
				}
			}
		}
		const regionalDefs = definePluginCommands(RegionalForecast, { forecast: valueSpec })
		@Plugin()
		class Duplicate extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'first' }))
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'duplicate' }))
			}
		}
		const duplicateDefs = definePluginCommands(Duplicate, { forecast: valueSpec })
		lowerTestPlugin(RegionalForecast)
		lowerTestPlugin(Duplicate)
		const east = host.fork(RegionalForecast, 'east')
		host.add(Duplicate).start(RegionalForecast).start(east).start(Duplicate)
		await host.commitAllowFail()
		expect(rejection).toMatchObject({
			_tag: 'CommandConfigError',
			message: expect.stringContaining('default Plugin node'),
		})
		expect(host.isRunning(Duplicate)).toBe(false)
		expect(
			catalog.snapshot().descriptors.map(({ definition, name }) => ({ definition, name })),
		).toEqual([{ definition: RegionalForecast.address(), name: 'forecast' }])
		expect(await catalog.execute(regionalDefs.forecast, {})).toEqual(
			Result.ok({ value: 'default' }),
		)
	})

	it('detaches valid output and reports invalid wire values after the handler has run', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		const result = { value: 'original' }
		let completed = 0
		@Plugin()
		class Writer extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(defs.write, ({ valid }) => {
					completed++
					return Result.ok(valid ? result : { value: 42 as never })
				})
			}
		}
		const defs = definePluginCommands(Writer, {
			write: defineCommandSpec({
				description: 'Write and return its receipt.',
				input: Type.Object({ valid: Type.Boolean() }),
				output: Type.Object({ value: Type.String() }),
			}),
		})
		lowerTestPlugin(Writer)
		host.add(Writer).start(Writer)
		await host.commit()
		const target = { definition: Writer.address(), name: 'write' }
		const catalog = host.ctx.service(Commands)
		const receipt = await catalog.execute(target, { valid: true })
		result.value = 'changed'
		expect(receipt).toEqual(Result.ok({ value: 'original' }))
		expect(await catalog.execute(target, { valid: false })).toMatchObject({
			error: { _tag: 'OutputEncodingError' },
		})
		expect(completed).toBe(2)
	})

	it('rejects stale definitions after a replacement and isolates their disposers', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let retained!: Disposable
		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV1 extends BasePlugin {
			override init() {
				retained = this.ctx
					.service(Commands)
					.register(
						{ get: valueSpec },
						{ get: () => Result.ok({ value: 'v1' }) },
						{ prefix: 'example.value' },
					)
			}
		}
		const firstDefs = definePluginCommands(CommandOwnerV1, {
			example: { value: { get: valueSpec } },
		})

		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV2 extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(secondDefs.example.value.get, () => Result.ok({ value: 'v2' }))
			}
		}
		const secondDefs = definePluginCommands(CommandOwnerV2, {
			example: {
				value: {
					get: defineCommandSpec({
						description: valueSpec.description,
						input: valueSpec.input,
						output: valueSpec.output,
					}),
				},
			},
		})

		lowerTestPlugin(CommandOwnerV1, { id: 'command-owner-generation' })
		lowerTestPlugin(CommandOwnerV2, { id: 'command-owner-generation' })
		const endpoint = await createCommandEndpoint(
			defineCommandApi({ owner: { get: firstDefs.example.value.get } }),
		)
		using rpc = new RpcStub(endpoint.openSession(host.ctx.service(Commands)))
		host.add(CommandOwnerV1)
		host.cfg(CommandOwnerV1).setAutoStart(true)
		host.start(CommandOwnerV1)
		await host.commit()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.address(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v1',
			},
		})

		using owner = await rpc.owner
		await expect(owner.get({})).resolves.toMatchObject({ value: 'v1' })

		host.replace(CommandOwnerV1, CommandOwnerV2)
		await host.commit()
		await expect(owner.get({})).rejects.toMatchObject({
			commandFailure: { _tag: 'PublicationGoneError' },
		})
		const catalog = host.ctx.service(Commands)
		await expect(catalog.execute(firstDefs.example.value.get, {})).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
		})
		await expect(catalog.execute(secondDefs.example.value.get, {})).resolves.toEqual(
			Result.ok({ value: 'v2' }),
		)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.address(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v2',
			},
		})
		retained[Symbol.dispose]()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.address(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v2',
			},
		})

		host.remove(CommandOwnerV2)
		await host.commit()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'example.value.get'),
		).toBe(false)
	})

	it('manual disposal withdraws a command without cancelling entered work', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let disposeManual!: () => void
		let started!: () => void
		let release!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))
		const gate = new Promise<void>((resolve) => (release = resolve))

		@Plugin({ displayName: 'ManualCommandOwner' })
		class ManualCommandOwner extends BasePlugin {
			override init() {
				const registration = this.ctx
					.service(Commands)
					.register(defs.owner.manual.dispose, async () => {
						started()
						await gate
						return Result.ok({ completed: true })
					})
				disposeManual = () => registration[Symbol.dispose]()
				this.ctx
					.service(Commands)
					.register(defs.owner.manual.sibling, () => Result.ok({ value: 'live' }))
			}
		}
		const defs = definePluginCommands(ManualCommandOwner, {
			owner: {
				manual: {
					dispose: defineCommandSpec({
						description: 'Run until its manual registration is disposed.',
						input: Type.Object({}),
						output: Type.Object({ completed: Type.Boolean() }),
					}),
					sibling: valueSpec,
				},
			},
		})

		lowerTestPlugin(ManualCommandOwner)
		host.add(ManualCommandOwner)
		host.cfg(ManualCommandOwner).setAutoStart(true)
		host.start(ManualCommandOwner)
		await host.commit()
		const pending = host.ctx.service(Commands).execute(defs.owner.manual.dispose, {})
		await didStart

		disposeManual()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.manual.dispose'),
		).toBe(false)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: ManualCommandOwner.address(), name: 'owner.manual.dispose' }, {}),
		).resolves.toMatchObject({
			status: 'error',
			error: {
				_tag: 'CommandNotFoundError',
			},
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: ManualCommandOwner.address(), name: 'owner.manual.sibling' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'live',
			},
		})

		release()
		await expect(pending).resolves.toMatchObject({ status: 'ok', value: { completed: true } })
	})

	it('identifies the definition, member, schema and nested field of an invalid definition', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let failure: unknown
		@Plugin()
		class Broken extends BasePlugin {
			override init() {
				try {
					this.ctx.service(Commands).register(defs.forecast, () => Result.ok({ city: 'Shanghai' }))
				} catch (cause) {
					failure = cause
					throw cause
				}
			}
		}
		const defs = definePluginCommands(Broken, {
			forecast: defineCommandSpec({
				description: 'Invalid forecast.',
				input: Type.Object({}),
				output: Type.Object({ city: Type.String({ customKeyword: true }) }),
			}),
		})
		lowerTestPlugin(Broken)
		host.add(Broken).start(Broken)
		await host.commitAllowFail()
		expect(failure).toMatchObject({
			_tag: 'CommandConfigError',
			details: {
				definition: formatPluginDefinitionReference(Broken.address()),
				command: 'forecast',
				field: 'output',
				path: ['properties', 'city', 'customKeyword'],
			},
		})
		expect(host.ctx.service(Commands).snapshot().descriptors).toEqual([])
	})
	it('rolls back registrations when plugin startup fails', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		@Plugin({ displayName: 'BrokenCommandOwner' })
		class BrokenCommandOwner extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(defs.example.value.get, () => Result.ok({ value: 'broken' }))
				throw new Error('startup failed')
			}
		}
		const defs = definePluginCommands(BrokenCommandOwner, {
			example: { value: { get: valueSpec } },
		})

		lowerTestPlugin(BrokenCommandOwner)
		host.add(BrokenCommandOwner)
		host.cfg(BrokenCommandOwner).setAutoStart(true)
		host.start(BrokenCommandOwner)
		await host.commitAllowFail()

		expect(host.isRunning(BrokenCommandOwner)).toBe(false)
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'example.value.get'),
		).toBe(false)
	})

	it('rolls back a failed registration batch and returns a disposable for a successful batch', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let disposeBatch!: () => void
		let duplicate: unknown
		@Plugin()
		class BatchOwner extends BasePlugin {
			override init() {
				const catalog = this.ctx.service(Commands)
				catalog.register(conflicting.existing, () => Result.ok({ value: 'first' }))
				try {
					catalog.register(conflicting, {
						partial: () => Result.ok({ value: 'partial' }),
						existing: () => Result.ok({ value: 'duplicate' }),
					})
				} catch (error) {
					duplicate = error
				}
				const batch = catalog.register(group, {
					partial: ({ count }) => Result.ok(count + 1),
					other: () => Result.ok({ value: 'other' }),
				})
				expect(Reflect.ownKeys(batch)).toEqual([Symbol.dispose])
				disposeBatch = () => {
					batch[Symbol.dispose]()
					batch[Symbol.dispose]()
				}
			}
		}
		const conflicting = definePluginCommands(BatchOwner, {
			partial: valueSpec,
			existing: valueSpec,
		})
		const group = definePluginCommands(BatchOwner, {
			partial: defineCommandSpec({
				description: 'Increment a count.',
				input: Type.Object({ count: Type.Integer() }),
				output: Type.Integer(),
			}),
			other: valueSpec,
		})
		lowerTestPlugin(BatchOwner)
		host.add(BatchOwner).start(BatchOwner)
		await host.commit()

		const catalog = host.ctx.service(Commands)
		expect(duplicate).toMatchObject({
			_tag: 'CommandConfigError',
			details: { command: 'existing' },
		})
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual([
			'existing',
			'other',
			'partial',
		])
		await expect(catalog.execute(group.partial, { count: 1 })).resolves.toEqual(Result.ok(2))
		await expect(catalog.execute(group.other, {})).resolves.toEqual(Result.ok({ value: 'other' }))

		disposeBatch()
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['existing'])
		await expect(catalog.execute(group.partial, { count: 1 })).resolves.toMatchObject({
			error: { _tag: 'CommandNotFoundError' },
		})
		await expect(catalog.execute(conflicting.existing, {})).resolves.toEqual(
			Result.ok({ value: 'first' }),
		)
	})

	it('keeps cached service views and cleanup isolated between plugin owners', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		@Plugin({ displayName: 'CommandOwnerA' })
		class CommandOwnerA extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(aDefs.owner.a.get, () => Result.ok({ value: 'a' }))
			}
		}
		const aDefs = definePluginCommands(CommandOwnerA, { owner: { a: { get: valueSpec } } })

		@Plugin({ displayName: 'CommandOwnerB' })
		class CommandOwnerB extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(bDefs.owner.b.get, () => Result.ok({ value: 'b' }))
			}
		}
		const bDefs = definePluginCommands(CommandOwnerB, { owner: { b: { get: valueSpec } } })

		lowerTestPlugin(CommandOwnerA)
		lowerTestPlugin(CommandOwnerB)
		host.add([CommandOwnerA, CommandOwnerB])
		host.cfg(CommandOwnerA).setAutoStart(true)
		host.start(CommandOwnerA)
		host.cfg(CommandOwnerB).setAutoStart(true)
		host.start(CommandOwnerB)
		await host.commit()

		expect(host.require(CommandOwnerA).ctx.service(Commands)).not.toBe(
			host.require(CommandOwnerB).ctx.service(Commands),
		)
		host.remove(CommandOwnerA)
		await host.commit()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.a.get'),
		).toBe(false)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerB.address(), name: 'owner.b.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'b',
			},
		})
	})

	it('starts, lists and stops plugins through Script governance', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands()],
		})

		@Plugin({ displayName: 'ManagedPlugin' })
		class ManagedPlugin extends BasePlugin {}

		lowerTestPlugin(ManagedPlugin)
		host.add(ManagedPlugin)
		await host.commit()
		const address = parsePluginNodeAddress(ManagedPlugin.nodeAddress())
		await using scope = createScriptScope({ ctx: host.ctx })
		const plugin = scope.sdk.plugin(address)
		await plugin.start()
		expect(await plugin.status()).toMatchObject({
			address,
			displayName: 'ManagedPlugin',
			autoStart: false,
			sessionIntent: 'run',
			lifecycleState: 'running',
		})
		expect(await scope.sdk.plugins.list()).toMatchObject({
			nodes: [expect.objectContaining({ address, lifecycleState: 'running' })],
		})
		expect(host.ctx.service(Commands).snapshot().descriptors).toEqual([])
		await plugin.stop()
		expect(await plugin.status()).toMatchObject({
			address,
			autoStart: false,
			sessionIntent: 'inherit',
			lifecycleState: 'stopped',
		})
		host.remove(ManagedPlugin)
		await host.commit()
		expect(await plugin.status()).toBeNull()
	})

	it('restarts the required dependent closure through Script governance', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands()],
		})

		let providerStarts = 0
		let consumerStarts = 0

		@Plugin({ displayName: 'ManagedProvider' })
		class ManagedProvider extends BasePlugin {
			override init() {
				providerStarts++
			}
		}

		@Plugin({ displayName: 'ManagedConsumer' })
		class ManagedConsumer extends BasePlugin {
			constructor(readonly provider: ManagedProvider) {
				super()
			}

			override init() {
				consumerStarts++
			}
		}
		lowerTestPlugin(ManagedProvider)
		lowerTestPlugin(ManagedConsumer, { requires: [ManagedProvider] })
		host.add([ManagedProvider, ManagedConsumer])
		host.cfg(ManagedProvider).setAutoStart(true)
		host.start(ManagedProvider)
		host.cfg(ManagedConsumer).setAutoStart(true)
		host.start(ManagedConsumer)
		await host.commit()

		expect({ providerStarts, consumerStarts }).toEqual({ providerStarts: 1, consumerStarts: 1 })
		const providerAddress = parsePluginNodeAddress(ManagedProvider.nodeAddress())
		await using scope = createScriptScope({ ctx: host.ctx })
		const provider = scope.sdk.plugin(providerAddress)
		await provider.restart()
		expect(await provider.status()).toMatchObject({
			address: providerAddress,
			lifecycleState: 'running',
		})
		expect({ providerStarts, consumerStarts }).toEqual({ providerStarts: 2, consumerStarts: 2 })
	})
})

it('keeps empty publications out of the catalog and reports only committed revisions', async () => {
	const prepared = Promise.withResolvers<void>()
	const publish = Promise.withResolvers<void>()
	const barrier = defineHostService({
		name: 'CommandEmptyPublicationBarrier',
		provides: [],
		lifecycle: () => ({
			async prepareCommit({ started }) {
				if (started.length === 0) return
				prepared.resolve()
				await publish.promise
			},
		}),
	})
	const onInvoke = vi.fn()
	await using host = await createServiceInternalTestHarness({
		services: [commands({ onInvoke }), barrier],
	})
	const catalog = host.ctx.service(Commands)
	const seen: number[] = []
	using _subscription = {
		[Symbol.dispose]: catalog.subscribe((revision) => {
			seen.push(revision)
		}),
	}
	const initial = catalog.snapshot()
	let registration!: Disposable
	@Plugin()
	class Volatile extends BasePlugin {
		override init() {
			registration = this.ctx
				.service(Commands)
				.register(defs.value, () => Result.ok({ value: 'present' }))
		}
	}
	const defs = definePluginCommands(Volatile, { value: valueSpec })
	lowerTestPlugin(Volatile)
	host.add(Volatile).start(Volatile)
	const committing = host.commit()
	await prepared.promise
	registration[Symbol.dispose]()
	publish.resolve()
	await committing
	expect(catalog.snapshot()).toBe(initial)
	expect(seen).toEqual([])
	expect(onInvoke).not.toHaveBeenCalled()
	await expect(catalog.execute(undefined as never, {})).resolves.toMatchObject({
		error: { _tag: 'CommandNotFoundError' },
	})
})
