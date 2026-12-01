import { commands, Commands, type HostCommandCall } from '@pluxel/services/commands'
import { createContext, PermissionEngineError } from '@pluxel/services/permissions'
import { managementCommands } from '@pluxel/services/management/commands'
import { defineCommand, Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { createServiceInternalTestHarness } from '@pluxel/services/internal/test'
import { BasePlugin, Plugin } from '@pluxel/core/internal/test'
import { parsePluginNodeAddress } from '@pluxel/core'
import { describe, expect, it, vi } from 'vitest'
import { lowerTestPlugin } from '../helpers/lowered-plugin'

function valueDefinition(value: string, name = 'example.value.get') {
	return {
		name,
		description: 'Read the value owned by the active plugin generation.',
		input: obj({}),
		execute: () => Result.ok({ value }),
	}
}

const call = { permissionContext: createContext('job:commands-test') }

describe('CommandsService', () => {
	it('classifies unreadable trusted context and execution faults as INTERNAL', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })
		const registration = host.ctx
			.service(Commands)
			.register(defineCommand(valueDefinition('ready')))
		const signalError = new Error('signal getter failed')
		const unreadableSignal = Object.defineProperty({}, 'signal', {
			get() {
				throw signalError
			},
		})
		await expect(registration.execute({}, unreadableSignal)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: signalError },
		})
		await expect(registration.execute({}, { signal: {} } as never)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'INTERNAL', cause: expect.any(TypeError) },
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
			readonly export = this.ctx.service(Commands).register({
				name: 'report.export',
				description: 'Export a report for the current authenticated identity.',
				input: obj({ mode: Type.String() }),
				execute({ mode }, { permissionContext }) {
					entered++
					if (mode === 'unavailable') throw unavailable
					if (mode === 'fault') throw fault
					if (mode === 'deny') return Result.err({ code: 'FORBIDDEN', message: 'Denied' })
					return Result.ok(permissionContext.subjectKey)
				},
			})
		}

		lowerTestPlugin(ProtectedCommands)
		host.add(ProtectedCommands)
		host.start(ProtectedCommands)
		await host.commit()
		const catalog = host.ctx.service(Commands)
		const handle = host.require(ProtectedCommands).export
		const permissionContext = createContext('discord:42')
		await expect(catalog.execute('report.export', { mode: 'allow' })).resolves.toMatchObject({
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
			catalog.execute('report.export', { mode: 'allow', permissionContext }, { permissionContext }),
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
			readonly wait = this.ctx.service(Commands).register({
				name: 'permission.wait',
				description: 'Hold an admitted call until its permission context is cancelled.',
				input: obj({}),
				async execute(_input, { permissionContext, signal }) {
					entered++
					handlerSignal = signal
					identitySignal = permissionContext.signal
					started.resolve()
					await new Promise<never>((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(signal.reason), { once: true })
					})
					return Result.ok(null)
				},
			})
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
						return Result.ok()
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
		const pending = host.ctx.service(Commands).execute('owner.long.run', {}, call)
		await didStart
		host.remove(LongCommandOwner)
		await host.commit()

		await expect(pending).resolves.toMatchObject({ status: 'error', error: { code: 'ABORTED' } })
		expect(order).toEqual(['abort', 'cleanup'])
		expect(
			host.ctx
				.service(Commands)
				.list()
				.some(({ name }) => name === 'owner.long.run'),
		).toBe(false)
		await expect(captured.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: {
				code: 'COMMAND_NOT_FOUND',
			},
		})
	})

	it('accepts package subpath addresses at the management command boundary', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands(), managementCommands()],
		})
		const address = {
			definition: {
				entry: { kind: 'package-subpath', packageName: '@example/services', subpath: './plugins' },
				exportName: 'AdminPlugin',
			},
			variant: 'default',
		}
		await expect(
			host.ctx.service(Commands).execute('plugin.status.get', { address }),
		).resolves.toMatchObject({
			status: 'error',
			error: {
				code: 'REJECTED',
				reason: 'plugin_not_found',
				message: 'Plugin not found: package:@example/services/plugins::AdminPlugin',
			},
		})
	})

	it('publishes stable catalog snapshots across command registration and owner removal', async () => {
		await using host = await createServiceInternalTestHarness({ services: [commands()] })

		await host.commit()
		const catalog = host.ctx.service(Commands)
		const initial = catalog.snapshot()
		expect(catalog.snapshot()).toBe(initial)
		expect(catalog.list()).toBe(initial.descriptors)
		expect(catalog.list()).toEqual([])
		const revisions: number[] = []
		const unsubscribe = catalog.subscribe((snapshot) => revisions.push(snapshot.revision))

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
		expect(catalog.list().map(({ name }) => name)).toEqual(['owner.observed.get'])
		await expect(catalog.execute('owner.observed.get', {}, call)).resolves.toEqual(
			Result.ok({ value: 'observed' }),
		)
		host.remove(ObservedCommandOwner)
		await host.commit()
		unsubscribe()

		expect(catalog.list()).toEqual([])
		await expect(catalog.execute('owner.observed.get', {}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'COMMAND_NOT_FOUND' },
		})
		expect(revisions).toEqual([initial.revision + 1, initial.revision + 2])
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
			host.ctx.service(Commands).execute('example.value.get', {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v1',
			},
		})

		host.replace(CommandOwnerV1, CommandOwnerV2)
		await host.commit()
		await expect(
			host.ctx.service(Commands).execute('example.value.get', {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'v2',
			},
		})
		await expect(retained.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'COMMAND_NOT_FOUND' },
		})
		retained.dispose()
		await expect(
			host.ctx.service(Commands).execute('example.value.get', {}, call),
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
				.list()
				.some(({ name }) => name === 'example.value.get'),
		).toBe(false)
		await expect(retained.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'COMMAND_NOT_FOUND' },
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
				.list()
				.some(({ name }) => name === 'owner.manual.dispose'),
		).toBe(false)
		await expect(captured.execute({}, call)).resolves.toMatchObject({
			status: 'error',
			error: { code: 'COMMAND_NOT_FOUND' },
		})
		await expect(
			host.ctx.service(Commands).execute('owner.manual.dispose', {}, call),
		).resolves.toMatchObject({
			status: 'error',
			error: {
				code: 'COMMAND_NOT_FOUND',
			},
		})
		await expect(
			host.ctx.service(Commands).execute('owner.manual.sibling', {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'live',
			},
		})

		release()
		await expect(pending).resolves.toMatchObject({ status: 'ok', value: { completed: true } })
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
				.list()
				.some(({ name }) => name === 'example.value.get'),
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
				.list()
				.some(({ name }) => name === 'owner.a.get'),
		).toBe(false)
		await expect(
			host.ctx.service(Commands).execute('owner.b.get', {}, call),
		).resolves.toMatchObject({
			status: 'ok',
			value: {
				value: 'b',
			},
		})
	})

	it('executes management commands through the existing lifecycle use case', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands(), managementCommands()],
		})

		@Plugin({ displayName: 'ManagedPlugin' })
		class ManagedPlugin extends BasePlugin {}

		lowerTestPlugin(ManagedPlugin)
		host.add(ManagedPlugin)
		await host.commit()
		const address = parsePluginNodeAddress(ManagedPlugin.nodeAddress())
		const started = await host.ctx.service(Commands).execute('plugin.start', {
			address,
		})
		expect(started).toMatchObject({
			status: 'ok',
			value: {
				address,
				displayName: 'ManagedPlugin',
				autoStart: false,
				sessionIntent: 'run',
				desiredState: 'running',
				activationReason: 'session',
				lifecycleState: 'running',
			},
		})

		const listed = await host.ctx.service(Commands).execute('plugin.list', {})
		expect(listed).toMatchObject({
			status: 'ok',
			value: {
				plugins: [expect.objectContaining({ address, lifecycleState: 'running' })],
				summary: { total: 1, running: 1, stopped: 0, autoStart: 0 },
			},
		})

		const stopped = await host.ctx.service(Commands).execute('plugin.stop', {
			address,
		})
		expect(stopped).toMatchObject({
			status: 'ok',
			value: {
				address,
				autoStart: false,
				sessionIntent: 'inherit',
				desiredState: 'stopped',
				activationReason: null,
				lifecycleState: 'stopped',
			},
		})
		host.remove(ManagedPlugin)
		await host.commit()
		await expect(
			host.ctx.service(Commands).execute('plugin.status.get', { address }),
		).resolves.toMatchObject({
			status: 'error',
			error: { code: 'REJECTED', reason: 'plugin_not_found' },
		})
	})

	it('restarts the required dependent closure through management commands', async () => {
		await using host = await createServiceInternalTestHarness({
			workbench: false,
			services: [commands(), managementCommands()],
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
		const restarted = await host.ctx.service(Commands).execute('plugin.restart', {
			address: providerAddress,
		})

		expect(restarted).toMatchObject({
			status: 'ok',
			value: {
				address: providerAddress,
				autoStart: true,
				sessionIntent: 'inherit',
				desiredState: 'running',
				activationReason: 'auto-start',
				lifecycleState: 'running',
			},
		})
		expect({ providerStarts, consumerStarts }).toEqual({ providerStarts: 2, consumerStarts: 2 })
	})
})
