import { setTimeout as nativeDelay } from 'node:timers/promises'
import {
	commands,
	Commands,
	type HostCommandCall,
	type HostCommandRegistration,
} from '@pluxel/services/commands'
import { createContext, PermissionEngineError } from '@pluxel/services/permissions'
import { createScriptScope } from '@pluxel/agent-sdk/host'
import { defineHostService } from '@pluxel/host'
import { Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { formatPluginNodeReference, parsePluginNodeAddress } from '@pluxel/core'
import { describe, expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

function valueDefinition(value: string, name = 'example.value.get') {
	return {
		name,
		description: 'Read the value owned by the active plugin generation.',
		input: obj({}),
		output: obj({ value: Type.String() }),
		execute: () => Result.ok({ value }),
	}
}

const call = { permissionContext: createContext('job:commands-test') }

describe('CommandsService', () => {
	it('classifies unreadable trusted context and execution faults as INTERNAL', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let registration!: { execute(candidate: {}, context: HostCommandCall): Promise<unknown> }
		@Plugin()
		class ValueOwner extends BasePlugin {
			override init() {
				registration = this.ctx.service(Commands).register(valueDefinition('ready'))
			}
		}
		lowerTestPlugin(ValueOwner)
		host.add(ValueOwner).start(ValueOwner)
		await host.commit()
		const signalError = new Error('signal getter failed')
		const unreadableSignal = Object.defineProperty({ ...call }, 'signal', {
			get() {
				throw signalError
			},
		})
		await expect(registration.execute({}, unreadableSignal)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: signalError },
		})
		await expect(registration.execute({}, { ...call, signal: {} } as never)).resolves.toMatchObject(
			{
				status: 'error',
				error: { code: 'INTERNAL', cause: expect.any(TypeError) },
			},
		)

		const spreadError = new Error('context spread failed')
		const unreadableFields = new Proxy(call, {
			ownKeys() {
				throw spreadError
			},
		})
		await expect(registration.execute({}, unreadableFields)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: spreadError },
		})
	})

	it('requires a native trusted identity and maps permission dependencies at the business boundary', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let entered = 0
		const unavailable = new PermissionEngineError('NOT_READY', 'permission provider starting')
		const fault = Object.assign(new Error('unrelated dependency'), { code: 'NOT_READY' })

		@Plugin()
		class ProtectedCommands extends BasePlugin {
			export!: ReturnType<ProtectedCommands['publish']>
			override init() {
				this.export = this.publish()
			}
			private publish() {
				return this.ctx.service(Commands).register({
					name: 'report.export',
					description: 'Export a report for the current authenticated identity.',
					input: obj({ mode: Type.String() }),
					output: Type.String(),
					execute({ mode }, { permissionContext }) {
						entered++
						if (mode === 'unavailable') throw unavailable
						if (mode === 'fault') throw fault
						if (mode === 'deny') return Result.err({ code: 'FORBIDDEN', message: 'Denied' })
						return Result.ok(permissionContext.subjectKey)
					},
				})
			}
		}

		lowerTestPlugin(ProtectedCommands)
		host.add(ProtectedCommands)
		host.start(ProtectedCommands)
		await host.commit()
		const catalog = host.ctx.service(Commands)
		const handle = host.require(ProtectedCommands).export
		const permissionContext = createContext('discord:42')
		await expect(
			catalog.execute(
				{ node: ProtectedCommands.nodeAddress(), name: 'report.export' },
				{ mode: 'allow' },
				undefined as never,
			),
		).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: expect.any(TypeError) },
		})
		await expect(
			handle.execute({ mode: 'allow' }, { permissionContext: { ...permissionContext } as never }),
		).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: expect.any(TypeError) },
		})
		await expect(
			catalog.execute(
				{ node: ProtectedCommands.nodeAddress(), name: 'report.export' },
				{ mode: 'allow', permissionContext },
				{ permissionContext },
			),
		).resolves.toMatchObject({ status: 'error', error: { code: 'INPUT_VALIDATION' } })
		expect(entered).toBe(0)
		await expect(handle.execute({ mode: 'allow' }, { permissionContext })).resolves.toEqual(
			Result.ok('discord:42'),
		)
		await expect(handle.execute({ mode: 'deny' }, { permissionContext })).resolves.toMatchObject({
			status: 'error',
			error: { code: 'FORBIDDEN' },
		})
		await expect(
			handle.execute({ mode: 'unavailable' }, { permissionContext }),
		).resolves.toMatchObject({
			status: 'error',
			error: { code: 'DEPENDENCY', cause: unavailable },
		})
		await expect(handle.execute({ mode: 'fault' }, { permissionContext })).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: fault },
		})
	})

	it('composes the original identity signal, caller cancellation and deadline for the handler', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		let entered = 0
		let handlerSignal: AbortSignal | undefined
		let identitySignal: AbortSignal | undefined
		const started = Promise.withResolvers<void>()

		@Plugin()
		class WaitingCommand extends BasePlugin {
			wait!: ReturnType<WaitingCommand['publish']>
			override init() {
				this.wait = this.publish()
			}
			private publish() {
				return this.ctx.service(Commands).register({
					name: 'permission.wait',
					description: 'Hold an admitted call until its permission context is cancelled.',
					input: obj({}),
					output: Type.Null(),
					async execute(_input, { permissionContext, signal }) {
						entered++
						handlerSignal = signal
						identitySignal = permissionContext.signal
						started.resolve()
						await nativeDelay(30_000, undefined, { signal })
						return Result.ok(null)
					},
				})
			}
		}

		lowerTestPlugin(WaitingCommand)
		host.add(WaitingCommand)
		host.start(WaitingCommand)
		await host.commit()
		const { wait } = host.require(WaitingCommand)
		const preAborted = createContext('discord:42', { signal: AbortSignal.abort(null) })
		await expect(wait.execute({}, { permissionContext: preAborted })).resolves.toMatchObject({
			status: 'error',
			error: { code: 'ABORTED', cause: null },
		})
		expect(entered).toBe(0)

		const caller = new AbortController()
		const identity = new AbortController()
		const reason = new PermissionEngineError('NOT_READY', 'original caller cancellation reason')
		const pending = wait.execute(
			{},
			{
				permissionContext: createContext('discord:42', { signal: identity.signal }),
				signal: caller.signal,
			},
		)
		await started.promise
		expect(handlerSignal).toBe(identitySignal)
		caller.abort(reason)
		await expect(pending).resolves.toMatchObject({
			status: 'error',
			error: { code: 'ABORTED', cause: reason },
		})
		expect(handlerSignal?.reason).toBe(reason)
		expect(identity.signal.aborted).toBe(false)

		const nanCaller = new AbortController()
		const nanPending = wait.execute(
			{},
			{
				permissionContext: createContext('discord:42', { signal: nanCaller.signal }),
			},
		)
		await Promise.resolve()
		nanCaller.abort(Number.NaN)
		const nanResult = await nanPending
		expect(nanResult.isErr() && nanResult.error.code).toBe('ABORTED')
		expect(nanResult.isErr() && Object.is(nanResult.error.cause, Number.NaN)).toBe(true)

		vi.useFakeTimers()
		try {
			const expired = wait.execute({}, { ...call, deadlineMs: Date.now() + 30 })
			expect(entered).toBe(3)
			expect(handlerSignal).toBe(identitySignal)
			await vi.advanceTimersByTimeAsync(30)
			await expect(expired).resolves.toMatchObject({
				status: 'error',
				error: { code: 'TIMEOUT', cause: expect.any(Error) },
			})
			const expiredSignal = handlerSignal!
			const inherited = await wait.execute(
				{},
				{
					permissionContext: createContext('job:inherited-deadline', { signal: expiredSignal }),
				},
			)
			expect(inherited).toMatchObject({ status: 'error', error: { code: 'TIMEOUT' } })
			expect(inherited.isErr() && inherited.error.cause).toBe(expiredSignal.reason)
			expect(entered).toBe(3)
		} finally {
			vi.useRealTimers()
		}
	})

	it('aborts and drains owner commands before the plugin stop hook', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		const order: string[] = []
		let captured!: { execute(candidate: {}, context: HostCommandCall): Promise<unknown> }
		let started!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))

		@Plugin({ displayName: 'LongCommandOwner' })
		class LongCommandOwner extends BasePlugin {
			override init() {
				captured = this.ctx.service(Commands).register({
					name: 'owner.long.run',
					description: 'Run until the owner stops.',
					input: obj({}),
					output: Type.Null(),
					async execute(_input, { signal }) {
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
					},
				})
				return () => {
					order.push('cleanup')
				}
			}
		}

		lowerTestPlugin(LongCommandOwner)
		host.add(LongCommandOwner)
		host.cfg(LongCommandOwner).setAutoStart(true)
		host.start(LongCommandOwner)
		await host.commit()
		const pending = host.ctx
			.service(Commands)
			.execute({ node: LongCommandOwner.nodeAddress(), name: 'owner.long.run' }, {}, call)
		await didStart
		host.remove(LongCommandOwner)
		await host.commit()

		await expect(pending).resolves.toMatchObject({ status: 'error', error: { code: 'ABORTED' } })
		expect(order).toEqual(['abort', 'cleanup'])
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.long.run'),
		).toBe(false)
		await expect(captured.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: {
				code: 'PUBLICATION_GONE',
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
				this.ctx.service(Commands).register(valueDefinition('observed', 'owner.observed.get'))
			}
		}

		lowerTestPlugin(ObservedCommandOwner)
		host.add(ObservedCommandOwner)
		host.cfg(ObservedCommandOwner).setAutoStart(true)
		host.start(ObservedCommandOwner)
		await host.commit()
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['owner.observed.get'])
		await expect(
			catalog.execute(
				{ node: ObservedCommandOwner.nodeAddress(), name: 'owner.observed.get' },
				{},
				call,
			),
		).resolves.toEqual(Result.ok({ value: 'observed' }))
		expect(catalog.snapshot().revision).toBe(initial.revision + 1)
		host.remove(ObservedCommandOwner)
		await host.commit()

		expect(catalog.snapshot().descriptors).toEqual([])
		await expect(
			catalog.execute(
				{ node: ObservedCommandOwner.nodeAddress(), name: 'owner.observed.get' },
				{},
				call,
			),
		).resolves.toMatchObject({
			status: 'error',
			error: { code: 'COMMAND_NOT_FOUND' },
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
				forecast = owned.register(valueDefinition('sun', 'forecast'))
				withdrawn = owned.register(valueDefinition('rain', 'withdrawn'))
			}
		}
		lowerTestPlugin(Forecast)
		host.add(Forecast).start(Forecast)
		const commit = host.commit()
		const target = { node: Forecast.nodeAddress(), name: 'forecast' }
		try {
			await prepared.promise
			expect(catalog.snapshot()).toBe(initial)
			expect(await forecast.execute({}, call)).toMatchObject({
				error: { code: 'PUBLICATION_GONE' },
			})
			expect(await catalog.execute(target, {}, call)).toMatchObject({
				error: { code: 'COMMAND_NOT_FOUND' },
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
		expect(await forecast.execute({}, call)).toEqual(Result.ok({ value: 'sun' }))
		expect(await catalog.execute(target, {}, call)).toEqual(Result.ok({ value: 'sun' }))
		expect(await withdrawn.execute({}, call)).toMatchObject({ error: { code: 'PUBLICATION_GONE' } })
		expect(() =>
			host.require(Forecast).ctx.service(Commands).register(valueDefinition('late')),
		).toThrow('init()')
		expect(() => catalog.register(valueDefinition('root'))).toThrow('init()')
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
					.register(valueDefinition(node.variant === 'fork' ? node.forkId : 'default', 'forecast'))
			}
		}
		@Plugin()
		class Duplicate extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				owned.register(valueDefinition('first', 'forecast'))
				owned.register(valueDefinition('duplicate', 'forecast'))
			}
		}
		lowerTestPlugin(RegionalForecast)
		lowerTestPlugin(Duplicate)
		const east = host.fork(RegionalForecast, 'east')
		const west = host.fork(RegionalForecast, 'west')
		host.start(west).start(east)
		await host.commit()
		const callFork = (fork: string) =>
			catalog.execute({ node: RegionalForecast.nodeAddress(fork), name: 'forecast' }, {}, call)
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
		expect(await callFork('east')).toMatchObject({ error: { code: 'COMMAND_NOT_FOUND' } })
		expect(await callFork('west')).toEqual(Result.ok({ value: 'west' }))
	})

	it('detaches valid output and reports invalid wire values after the handler has run', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		const result = { value: 'original' }
		let completed = 0
		@Plugin()
		class Writer extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register({
					name: 'write',
					description: 'Write and return its receipt.',
					input: obj({ valid: Type.Boolean() }),
					output: obj({ value: Type.String() }),
					execute({ valid }) {
						completed++
						return Result.ok(valid ? result : { value: 42 as never })
					},
				})
			}
		}
		lowerTestPlugin(Writer)
		host.add(Writer).start(Writer)
		await host.commit()
		const target = { node: Writer.nodeAddress(), name: 'write' }
		const catalog = host.ctx.service(Commands)
		const receipt = await catalog.execute(target, { valid: true }, call)
		result.value = 'changed'
		expect(receipt).toEqual(Result.ok({ value: 'original' }))
		expect(await catalog.execute(target, { valid: false }, call)).toMatchObject({
			error: { code: 'OUTPUT_ENCODING' },
		})
		expect(completed).toBe(2)
	})

	it('keeps retained registration handles fixed to their original generation', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let retained!: {
			readonly descriptor: { readonly name: string }
			readonly execute: (candidate: {}, context: HostCommandCall) => Promise<unknown>
			readonly dispose: () => void
		}
		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV1 extends BasePlugin {
			override init() {
				retained = this.ctx.service(Commands).register(valueDefinition('v1'))
			}
		}

		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV2 extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(valueDefinition('v2'))
			}
		}

		lowerTestPlugin(CommandOwnerV1, { id: 'command-owner-generation' })
		lowerTestPlugin(CommandOwnerV2, { id: 'command-owner-generation' })
		host.add(CommandOwnerV1)
		host.cfg(CommandOwnerV1).setAutoStart(true)
		host.start(CommandOwnerV1)
		await host.commit()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v1',
			},
		})

		host.replace(CommandOwnerV1, CommandOwnerV2)
		await host.commit()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v2',
			},
		})
		await expect(retained.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'PUBLICATION_GONE' },
		})
		retained.dispose()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ node: CommandOwnerV1.nodeAddress(), name: 'example.value.get' }, {}, call),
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
		await expect(retained.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'PUBLICATION_GONE' },
		})
	})

	it('manual dispose revokes cached command wrappers without cancelling entered work', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		let disposeManual!: () => void
		let captured!: { execute(candidate: {}, context: HostCommandCall): Promise<unknown> }
		let started!: () => void
		let release!: () => void
		const didStart = new Promise<void>((resolve) => (started = resolve))
		const gate = new Promise<void>((resolve) => (release = resolve))

		@Plugin({ displayName: 'ManualCommandOwner' })
		class ManualCommandOwner extends BasePlugin {
			override init() {
				const registration = this.ctx.service(Commands).register({
					name: 'owner.manual.dispose',
					description: 'Run until its manual registration is disposed.',
					input: obj({}),
					output: obj({ completed: Type.Boolean() }),
					async execute() {
						started()
						await gate
						return Result.ok({ completed: true })
					},
				})
				captured = registration
				disposeManual = () => registration[Symbol.dispose]()
				this.ctx.service(Commands).register(valueDefinition('live', 'owner.manual.sibling'))
			}
		}

		lowerTestPlugin(ManualCommandOwner)
		host.add(ManualCommandOwner)
		host.cfg(ManualCommandOwner).setAutoStart(true)
		host.start(ManualCommandOwner)
		await host.commit()
		const pending = captured.execute({}, call)
		await didStart

		disposeManual()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.manual.dispose'),
		).toBe(false)
		await expect(captured.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'PUBLICATION_GONE' },
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute(
					{ node: ManualCommandOwner.nodeAddress(), name: 'owner.manual.dispose' },
					{},
					call,
				),
		).resolves.toMatchObject({
			status: 'error',
			error: {
				code: 'COMMAND_NOT_FOUND',
			},
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute(
					{ node: ManualCommandOwner.nodeAddress(), name: 'owner.manual.sibling' },
					{},
					call,
				),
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
					this.ctx.service(Commands).register({
						name: 'forecast',
						description: 'Invalid forecast.',
						input: obj({}),
						output: obj({ city: Type.String({ customKeyword: true }) }),
						execute: () => Result.ok({ city: 'Shanghai' }),
					})
				} catch (cause) {
					failure = cause
					throw cause
				}
			}
		}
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
				this.ctx.service(Commands).register(valueDefinition('broken'))
				throw new Error('startup failed')
			}
		}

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

	it('keeps cached service views and cleanup isolated between plugin owners', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		@Plugin({ displayName: 'CommandOwnerA' })
		class CommandOwnerA extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(valueDefinition('a', 'owner.a.get'))
			}
		}

		@Plugin({ displayName: 'CommandOwnerB' })
		class CommandOwnerB extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(valueDefinition('b', 'owner.b.get'))
			}
		}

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
				.execute({ node: CommandOwnerB.nodeAddress(), name: 'owner.b.get' }, {}, call),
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
			registration = this.ctx.service(Commands).register(valueDefinition('present'))
		}
	}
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
	await expect(catalog.execute(undefined as never, {}, call)).resolves.toMatchObject({
		error: { code: 'COMMAND_NOT_FOUND' },
	})
	await expect(catalog.execute(undefined as never, {}, {} as never)).resolves.toMatchObject({
		error: { code: 'INTERNAL' },
	})
})
