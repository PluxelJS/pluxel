import { setTimeout as nativeDelay } from 'node:timers/promises'
import {
	commands,
	Commands,
	defineCommandContext,
	defineCommands,
	type HostCommandCall,
	type HostCommandRegistration,
} from '@pluxel/services/commands'
import { createContext, permContext, PermissionEngineError } from '@pluxel/services/permissions'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { defineHostService } from '@pluxel/host'
import { Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { formatPluginNodeReference, parsePluginNodeAddress } from '@pluxel/core'
import { describe, expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

const valueSpec = {
	description: 'Read the value owned by the active plugin generation.',
	input: obj({}),
	output: obj({ value: Type.String() }),
}

describe('CommandsService', () => {
	it('classifies unreadable trusted context and execution faults as InternalCommandError', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let registration!: { execute(candidate: {}, context?: HostCommandCall): Promise<unknown> }
		@Plugin()
		class ValueOwner extends BasePlugin {
			override init() {
				registration = this.ctx
					.service(Commands)
					.register(valueDefs.read, () => Result.ok({ value: 'ready' }))
			}
		}
		const valueDefs = defineCommands.plugin(ValueOwner, { read: valueSpec })
		lowerTestPlugin(ValueOwner)
		host.add(ValueOwner).start(ValueOwner)
		await host.commit()
		const signalError = new Error('signal getter failed')
		const unreadableSignal = Object.defineProperty({}, 'signal', {
			get() {
				throw signalError
			},
		})
		await expect(registration.execute({}, unreadableSignal)).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'InternalCommandError', cause: signalError },
		})
		await expect(registration.execute({}, { signal: {} } as never)).resolves.toMatchObject({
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
		await expect(registration.execute({}, unreadableFields)).resolves.toMatchObject({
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
		const readerKey = defineCommandContext<{ id: string }>('reports.reader', {
			validate(value) {
				if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string')
					throw new TypeError('Expected a report reader')
			},
		})
		@Plugin()
		class CallerCommands extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(defs['report.read'], ({ mode }, ctx) => {
					entered++
					if (mode === 'fault') throw fault
					expect(ctx.get(readerKey)).toBe(ctx.reader)
					return Result.ok(ctx.reader.id)
				})
			}
		}
		const defs = defineCommands.plugin(CallerCommands, {
			'report.read': {
				description: 'Identify the reader',
				input: obj({ mode: Type.String() }),
				output: Type.String(),
				context: { reader: readerKey },
			},
		})
		lowerTestPlugin(CallerCommands)
		host.add(CallerCommands).start(CallerCommands)
		await host.commit()
		const catalog = host.ctx.service(Commands)
		const target = { node: CallerCommands.nodeAddress(), name: 'report.read' }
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
		expect(await catalog.execute(defs['report.read'], { mode: 'read' }, call)).toEqual(
			Result.ok('reader:42'),
		)
		const finish = onInvoke.mock.lastCall?.[0]
		expect(finish).toMatchObject({ phase: 'finish', outcome: 'ok' })
		expect(finish?.get(readerKey)).toBe(reader)
		expect(await catalog.execute(defs['report.read'], { mode: 'fault' }, call)).toMatchObject({
			error: { _tag: 'InternalCommandError', cause: fault },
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
					.register(defs['permission.wait'], async (_input, { signal, caller }) => {
						entered++
						handlerSignal = signal
						expect(caller.signal).toBe(signal)
						started.resolve()
						await nativeDelay(30_000, undefined, { signal })
						return Result.ok(null)
					})
			}
		}
		const defs = defineCommands.plugin(WaitingCommand, {
			'permission.wait': {
				description: 'Hold an admitted call until its permission context is cancelled.',
				input: obj({}),
				output: Type.Null(),
				context: { caller: permContext },
			},
		})

		lowerTestPlugin(WaitingCommand)
		host.add(WaitingCommand)
		host.start(WaitingCommand)
		await host.commit()
		const directory = host.ctx.service(Commands)
		const forSignal = (signal?: AbortSignal, run?: HostCommandCall) =>
			directory.execute(
				defs['permission.wait'],
				{},
				{
					...run,
					context: [permContext.of(createContext('discord:42', { signal }))],
				},
			)
		await expect(forSignal(AbortSignal.abort(null))).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'AbortedError', cause: null },
		})
		expect(entered).toBe(0)

		const caller = new AbortController()
		const identity = new AbortController()
		const reason = new PermissionEngineError('NOT_READY', 'original caller cancellation reason')
		const pending = forSignal(identity.signal, { signal: caller.signal })
		await started.promise

		caller.abort(reason)
		await expect(pending).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'AbortedError', cause: reason },
		})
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
		let captured!: { execute(candidate: {}, context?: HostCommandCall): Promise<unknown> }
		let started!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))

		@Plugin({ displayName: 'LongCommandOwner' })
		class LongCommandOwner extends BasePlugin {
			override init() {
				captured = this.ctx
					.service(Commands)
					.register(defs['owner.long.run'], async (_input, { signal }) => {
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
		const defs = defineCommands.plugin(LongCommandOwner, {
			'owner.long.run': {
				description: 'Run until the owner stops.',
				input: obj({}),
				output: Type.Null(),
			},
		})

		lowerTestPlugin(LongCommandOwner)
		host.add(LongCommandOwner)
		host.cfg(LongCommandOwner).setAutoStart(true)
		host.start(LongCommandOwner)
		await host.commit()
		const pending = host.ctx
			.service(Commands)
			.execute({ node: LongCommandOwner.nodeAddress(), name: 'owner.long.run' }, {})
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
		await expect(captured.execute({})).resolves.toMatchObject({
			status: 'error',
			error: {
				_tag: 'PublicationGoneError',
			},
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
					.register(defs['owner.observed.get'], () => Result.ok({ value: 'observed' }))
			}
		}
		const defs = defineCommands.plugin(ObservedCommandOwner, { 'owner.observed.get': valueSpec })

		lowerTestPlugin(ObservedCommandOwner)
		host.add(ObservedCommandOwner)
		host.cfg(ObservedCommandOwner).setAutoStart(true)
		host.start(ObservedCommandOwner)
		await host.commit()
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['owner.observed.get'])
		await expect(
			catalog.execute({ node: ObservedCommandOwner.nodeAddress(), name: 'owner.observed.get' }, {}),
		).resolves.toEqual(Result.ok({ value: 'observed' }))
		expect(catalog.snapshot().revision).toBe(initial.revision + 1)
		host.remove(ObservedCommandOwner)
		await host.commit()

		expect(catalog.snapshot().descriptors).toEqual([])
		await expect(
			catalog.execute({ node: ObservedCommandOwner.nodeAddress(), name: 'owner.observed.get' }, {}),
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
		let forecast!: HostCommandRegistration<{}, { value: string }>
		let withdrawn!: HostCommandRegistration<{}, { value: string }>

		@Plugin()
		class Forecast extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				forecast = owned.register(defs.forecast, () => Result.ok({ value: 'sun' }))
				withdrawn = owned.register(defs.withdrawn, () => Result.ok({ value: 'rain' }))
			}
		}
		const defs = defineCommands.plugin(Forecast, { forecast: valueSpec, withdrawn: valueSpec })
		lowerTestPlugin(Forecast)
		host.add(Forecast).start(Forecast)
		const commit = host.commit()
		const target = { node: Forecast.nodeAddress(), name: 'forecast' }
		try {
			await prepared.promise
			expect(catalog.snapshot()).toBe(initial)
			expect(await forecast.execute({})).toMatchObject({
				error: { _tag: 'PublicationGoneError' },
			})
			expect(await catalog.execute(target, {})).toMatchObject({
				error: { _tag: 'CommandNotFoundError' },
			})
			withdrawn.dispose()
		} finally {
			publish.resolve()
			await commit
		}
		const snapshot = catalog.snapshot()
		expect(snapshot).toEqual({ revision: initial.revision + 1, descriptors: [forecast.descriptor] })
		expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot)
		expect(forecast.descriptor).toMatchObject({
			name: target.name,
			node: parsePluginNodeAddress(target.node),
			outputSchema: { type: 'object' },
		})
		expect(await forecast.execute({})).toEqual(Result.ok({ value: 'sun' }))
		expect(await catalog.execute(target, {})).toEqual(Result.ok({ value: 'sun' }))
		expect(await withdrawn.execute({})).toMatchObject({ error: { _tag: 'PublicationGoneError' } })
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

	it('publishes fork-local members with independent admission and rejects duplicates on one node', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		const catalog = host.ctx.service(Commands)
		@Plugin({ forkable: true })
		class RegionalForecast extends BasePlugin {
			override init() {
				const node = this.ctx.pluginInfo.nodeAddress
				this.ctx
					.service(Commands)
					.register(regionalDefs.forecast, () =>
						Result.ok({ value: node.variant === 'fork' ? node.forkId : 'default' }),
					)
			}
		}
		const regionalDefs = defineCommands.plugin(RegionalForecast, { forecast: valueSpec })
		@Plugin()
		class Duplicate extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'first' }))
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'duplicate' }))
			}
		}
		const duplicateDefs = defineCommands.plugin(Duplicate, { forecast: valueSpec })
		lowerTestPlugin(RegionalForecast)
		lowerTestPlugin(Duplicate)
		expect(() => regionalDefs.forecast.on(Duplicate.nodeAddress())).toThrow(
			expect.objectContaining({ code: 'COMMAND_CONFIG' }),
		)
		const east = host.fork(RegionalForecast, 'east')
		const west = host.fork(RegionalForecast, 'west')
		host.start(west).start(east)
		await host.commit()
		const callFork = (fork: string) =>
			catalog.execute(regionalDefs.forecast.on(RegionalForecast.nodeAddress(fork)), {})
		const before = catalog.snapshot()
		expect(before.descriptors.map(({ name, node }) => [name, node])).toEqual([
			['forecast', parsePluginNodeAddress(RegionalForecast.nodeAddress('east'))],
			['forecast', parsePluginNodeAddress(RegionalForecast.nodeAddress('west'))],
		])
		expect(await callFork('east')).toEqual(Result.ok({ value: 'east' }))
		expect(await callFork('west')).toEqual(Result.ok({ value: 'west' }))
		host.add(Duplicate).start(Duplicate)
		await host.commitAllowFail()
		expect(host.isRunning(Duplicate)).toBe(false)
		expect(catalog.snapshot()).toBe(before)
		host.remove(Duplicate).stop(east)
		await host.commit()
		expect(await callFork('east')).toMatchObject({ error: { _tag: 'CommandNotFoundError' } })
		expect(await callFork('west')).toEqual(Result.ok({ value: 'west' }))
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
		const defs = defineCommands.plugin(Writer, {
			write: {
				description: 'Write and return its receipt.',
				input: obj({ valid: Type.Boolean() }),
				output: obj({ value: Type.String() }),
			},
		})
		lowerTestPlugin(Writer)
		host.add(Writer).start(Writer)
		await host.commit()
		const target = { node: Writer.nodeAddress(), name: 'write' }
		const catalog = host.ctx.service(Commands)
		const receipt = await catalog.execute(target, { valid: true })
		result.value = 'changed'
		expect(receipt).toEqual(Result.ok({ value: 'original' }))
		expect(await catalog.execute(target, { valid: false })).toMatchObject({
			error: { _tag: 'OutputEncodingError' },
		})
		expect(completed).toBe(2)
	})

	it('keeps retained registration handles fixed to their original generation', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let retained!: {
			readonly descriptor: { readonly name: string }
			readonly execute: (candidate: {}, context?: HostCommandCall) => Promise<unknown>
			readonly dispose: () => void
		}
		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV1 extends BasePlugin {
			override init() {
				retained = this.ctx
					.service(Commands)
					.register(firstDefs['example.value.get'], () => Result.ok({ value: 'v1' }))
			}
		}
		const firstDefs = defineCommands.plugin(CommandOwnerV1, { 'example.value.get': valueSpec })

		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV2 extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(secondDefs['example.value.get'], () => Result.ok({ value: 'v2' }))
			}
		}
		const secondDefs = defineCommands.plugin(CommandOwnerV2, { 'example.value.get': valueSpec })

		lowerTestPlugin(CommandOwnerV1, { id: 'command-owner-generation' })
		lowerTestPlugin(CommandOwnerV2, { id: 'command-owner-generation' })
		host.add(CommandOwnerV1)
		host.cfg(CommandOwnerV1).setAutoStart(true)
		host.start(CommandOwnerV1)
		await host.commit()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v1',
			},
		})

		host.replace(CommandOwnerV1, CommandOwnerV2)
		await host.commit()
		const catalog = host.ctx.service(Commands)
		await expect(catalog.execute(firstDefs['example.value.get'], {})).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
		})
		await expect(catalog.execute(secondDefs['example.value.get'], {})).resolves.toEqual(
			Result.ok({ value: 'v2' }),
		)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v2',
			},
		})
		await expect(retained.execute({})).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})
		retained.dispose()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}),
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
		await expect(retained.execute({})).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})
	})

	it('manual dispose revokes cached command wrappers without cancelling entered work', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let disposeManual!: () => void
		let captured!: { execute(candidate: {}, context?: HostCommandCall): Promise<unknown> }
		let started!: () => void
		let release!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))
		const gate = new Promise<void>((resolve) => (release = resolve))

		@Plugin({ displayName: 'ManualCommandOwner' })
		class ManualCommandOwner extends BasePlugin {
			override init() {
				const registration = this.ctx
					.service(Commands)
					.register(defs['owner.manual.dispose'], async () => {
						started()
						await gate
						return Result.ok({ completed: true })
					})
				captured = registration
				disposeManual = () => registration[Symbol.dispose]()
				this.ctx
					.service(Commands)
					.register(defs['owner.manual.sibling'], () => Result.ok({ value: 'live' }))
			}
		}
		const defs = defineCommands.plugin(ManualCommandOwner, {
			'owner.manual.dispose': {
				description: 'Run until its manual registration is disposed.',
				input: obj({}),
				output: obj({ completed: Type.Boolean() }),
			},
			'owner.manual.sibling': valueSpec,
		})

		lowerTestPlugin(ManualCommandOwner)
		host.add(ManualCommandOwner)
		host.cfg(ManualCommandOwner).setAutoStart(true)
		host.start(ManualCommandOwner)
		await host.commit()
		const pending = captured.execute({})
		await didStart

		disposeManual()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.manual.dispose'),
		).toBe(false)
		await expect(captured.execute({})).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: ManualCommandOwner.nodeAddress(), name: 'owner.manual.dispose' }, {}),
		).resolves.toMatchObject({
			status: 'error',
			error: {
				_tag: 'CommandNotFoundError',
			},
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: ManualCommandOwner.nodeAddress(), name: 'owner.manual.sibling' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'live',
			},
		})

		release()
		await expect(pending).resolves.toMatchObject({ status: 'ok', value: { completed: true } })
	})

	it('identifies the fork, member, schema and nested field of an invalid definition', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let failure: unknown
		@Plugin({ forkable: true })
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
		const defs = defineCommands.plugin(Broken, {
			forecast: {
				description: 'Invalid forecast.',
				input: obj({}),
				output: obj({ city: Type.String({ customKeyword: true }) }),
			},
		})
		lowerTestPlugin(Broken)
		const east = host.fork(Broken, 'east')
		host.start(east)
		await host.commitAllowFail()
		expect(failure).toMatchObject({
			code: 'COMMAND_CONFIG',
			details: {
				node: formatPluginNodeReference(Broken.nodeAddress('east')),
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
					.register(defs['example.value.get'], () => Result.ok({ value: 'broken' }))
				throw new Error('startup failed')
			}
		}
		const defs = defineCommands.plugin(BrokenCommandOwner, { 'example.value.get': valueSpec })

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

	it('rolls back a failed registration batch and returns disposable handles for a successful batch', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let disposeBatch!: () => void
		let retained!: HostCommandRegistration<{ count: number }, number>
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
				retained = batch.partial
				disposeBatch = () => {
					batch[Symbol.dispose]()
					batch.dispose()
				}
			}
		}
		const conflicting = defineCommands.plugin(BatchOwner, {
			partial: valueSpec,
			existing: valueSpec,
		})
		const group = defineCommands.plugin(BatchOwner, {
			partial: {
				description: 'Increment a count.',
				input: obj({ count: Type.Integer() }),
				output: Type.Integer(),
			},
			other: valueSpec,
		})
		lowerTestPlugin(BatchOwner)
		host.add(BatchOwner).start(BatchOwner)
		await host.commit()

		const catalog = host.ctx.service(Commands)
		expect(duplicate).toMatchObject({ code: 'COMMAND_CONFIG', details: { command: 'existing' } })
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual([
			'existing',
			'other',
			'partial',
		])
		await expect(retained.execute({ count: 1 })).resolves.toEqual(Result.ok(2))
		await expect(catalog.execute(group.other, {})).resolves.toEqual(Result.ok({ value: 'other' }))

		disposeBatch()
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['existing'])
		await expect(retained.execute({ count: 1 })).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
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
				commandService.register(aDefs['owner.a.get'], () => Result.ok({ value: 'a' }))
			}
		}
		const aDefs = defineCommands.plugin(CommandOwnerA, { 'owner.a.get': valueSpec })

		@Plugin({ displayName: 'CommandOwnerB' })
		class CommandOwnerB extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(bDefs['owner.b.get'], () => Result.ok({ value: 'b' }))
			}
		}
		const bDefs = defineCommands.plugin(CommandOwnerB, { 'owner.b.get': valueSpec })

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
				.execute({ node: CommandOwnerB.nodeAddress(), name: 'owner.b.get' }, {}),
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
	let registration!: HostCommandRegistration<{}, { value: string }>
	@Plugin()
	class Volatile extends BasePlugin {
		override init() {
			registration = this.ctx
				.service(Commands)
				.register(defs.value, () => Result.ok({ value: 'present' }))
		}
	}
	const defs = defineCommands.plugin(Volatile, { value: valueSpec })
	lowerTestPlugin(Volatile)
	host.add(Volatile).start(Volatile)
	const committing = host.commit()
	await prepared.promise
	registration.dispose()
	publish.resolve()
	await committing
	expect(catalog.snapshot()).toBe(initial)
	expect(seen).toEqual([])
	expect(onInvoke).not.toHaveBeenCalled()
	await expect(catalog.execute(undefined as never, {})).resolves.toMatchObject({
		error: { _tag: 'CommandNotFoundError' },
	})
})
