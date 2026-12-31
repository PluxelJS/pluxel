import { setTimeout as nativeDelay } from 'node:timers/promises'
import { RpcStub } from 'capnweb'
import {
	DetachedPluginTargetError,
	isForkablePlugin,
	defineServiceRef,
	formatPluginDefinitionReference,
	type PluginConstructor,
	type PluginContext,
	type PluginInit,
	type PluginRef,
	type RootContext,
	type ServiceAccessOf,
	type ServiceRef,
} from '@pluxel/core'
import { Result as CoreResult, TaggedError } from '@pluxel/core/better-result'
import { createCoreContextHost, type CorePluginLifecycleHooks } from '@pluxel/core/host'
import {
	BasePlugin,
	createCoreInternalTestHost,
	Plugin,
	PluginPart,
} from '@pluxel/core/internal/test'
import {
	__definePluginRef,
	__setPluginDefinition,
	__setPluginParts,
	PLUGIN_LOWERING_ABI_VERSION,
	PluginLoweringError,
} from '@pluxel/core/toolchain'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { createCommandClient, openCapnwebSession } from '../src/capnweb'
import {
	Commands,
	Result,
	commands,
	createCommandGateway,
	defineCallContext,
	defineCommandApi,
	defineCommandSpec,
	describeCommand,
	definePluginCommands,
	type AnyTaggedError,
	type CommandFailure,
	type CommandsOptions,
	type CommandTarget,
} from '../src/pluxel'
import { Type } from '../src/typebox'

const valueSpec = defineCommandSpec({
	description: 'Read the value owned by the active plugin generation.',
	input: Type.Object({}),
	output: Type.Object({ value: Type.String() }),
	annotations: { effect: 'read' },
})

function lowerLocalPlugin(Target: PluginConstructor, id = Target.name): PluginConstructor {
	try {
		Target.definitionAddress()
		return Target
	} catch (error) {
		if (!(error instanceof PluginLoweringError) || error.code !== 'plugin_declaration_missing') {
			throw error
		}
	}
	__setPluginDefinition(Target, {
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		kind: 'plugin',
		definition: {
			entry: { kind: 'source-entry', sourceSpace: 'app', path: `pluxel-test:${id}` },
			exportName: 'Plugin',
		},
		...(isForkablePlugin(Target) ? { forkable: true } : {}),
	})
	return Target
}

function localPluginRef<T extends BasePlugin>(
	Target: PluginConstructor & (new (...args: any[]) => T),
	id = Target.name,
): PluginRef<T> {
	lowerLocalPlugin(Target, id)
	return __definePluginRef<T>({
		abiVersion: PLUGIN_LOWERING_ABI_VERSION,
		definition: Target.definitionAddress(),
	})
}

function createCommandsHost(
	options?: CommandsOptions,
	extraLifecycle?: (root: RootContext) => CorePluginLifecycleHooks,
) {
	const commandService = commands(options)
	return createCoreInternalTestHost(
		{},
		{
			createRootContext: (config) =>
				createCoreContextHost({
					...config,
					services: commandService.provides,
					createLifecycleHooks: (root) => {
						const base = commandService.lifecycle(root)
						const extra = extraLifecycle?.(root)
						if (!extra) return base
						return {
							...base,
							async prepareCommit(pub) {
								await base.prepareCommit?.(pub)
								await extra.prepareCommit?.(pub)
							},
						}
					},
				}).createRoot(),
		},
	)
}

describe('Commands Pluxel lifecycle', () => {
	it('owns a stable spec before the first description and executes that same schema', async () => {
		await using host = createCommandsHost()
		@Plugin()
		class SnapshotOwner extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(read, ({ id }) => Result.ok(id))
			}
		}
		const decode = (id: string) => id.toUpperCase()
		const id = Type.Transform(Type.String({ minLength: 2 }))
			.Decode(decode)
			.Encode(String)
		const input = Type.Object({ id })
		const output = Type.String({ maxLength: 3 })
		const cli = { routes: ['read'] }
		const keywords = ['original']
		const annotations = { effect: 'read' as const }
		const spec = defineCommandSpec({
			title: 'Read Item',
			description: 'Read',
			keywords,
			input,
			output,
			cli,
			annotations,
		})
		id.minLength = 1
		output.maxLength = 1
		cli.routes[0] = 'other'
		keywords.push('later')
		;(annotations as { effect: string }).effect = 'write'
		const { read } = definePluginCommands(localPluginRef(SnapshotOwner), { read: spec })
		expect(read.input.properties.id).not.toBe(id)
		expect(Object.isFrozen(read.input.properties.id)).toBe(true)
		expect(Object.isFrozen(read.output)).toBe(true)
		expect(Object.isFrozen(read.cli?.routes)).toBe(true)
		expect(Object.isFrozen(read.keywords)).toBe(true)
		expect(Object.isFrozen(read.annotations)).toBe(true)
		expect(Object.isFrozen(decode)).toBe(false)
		expect(describeCommand(read)).toMatchObject({
			title: 'Read Item',
			keywords: ['original'],
			inputSchema: { properties: { id: { minLength: 2 } } },
			outputSchema: { maxLength: 3 },
			cli: { routes: ['read'] },
			annotations: { effect: 'read' },
		})
		id.minLength = 3
		expect(read.input.properties.id.minLength).toBe(2)
		await host.start(SnapshotOwner)
		const service = host.ctx.service(Commands)
		await expect(service.execute(read, { id: 'x' })).resolves.toMatchObject({
			error: { _tag: 'InputValidationError' },
		})
		await expect(service.execute(read, { id: 'xy' })).resolves.toMatchObject({ value: 'XY' })
	})

	it('rejects hidden or computed spec data without executing it', () => {
		const get = vi.fn()
		const input = Type.Object({ id: Type.String() })
		const spec = {
			description: 'Read',
			input,
			output: Type.String(),
			annotations: { effect: 'read' as const },
		}
		Object.defineProperty(input.properties.id, 'minLength', { enumerable: true, get })
		expect(() => defineCommandSpec(spec)).toThrow(/input.properties.id.minLength/)
		const valid = { ...spec, input: Type.Object({}) }
		const keywords = Object.defineProperty(['tag'], '0', { get })
		expect(() => defineCommandSpec({ ...valid, keywords })).toThrow(/keywords/)
		const annotations = Object.defineProperty({}, 'effect', { enumerable: true, get })
		expect(() => defineCommandSpec({ ...valid, annotations: annotations as never })).toThrow(
			/annotations/,
		)
		const errors = Object.defineProperty([Error], '0', { get })
		expect(() => defineCommandSpec({ ...valid, errors: errors as never })).toThrow(/errors/)
		expect(() =>
			defineCommandSpec({
				...valid,
				cli: Object.defineProperty({}, 'routes', { value: [] }),
			}),
		).toThrow(/routes/)
		expect(get).not.toHaveBeenCalled()
	})

	it('checks JSON, keyword, and annotation fields at declaration time', () => {
		const options = {
			description: 'Read',
			input: Type.Object({}),
			output: Type.String(),
			annotations: { effect: 'read' as const },
		}
		for (const [field, value] of [
			['title', '  '],
			['keywords', []],
			['keywords', [' ']],
			['annotations', { readOnly: true }],
			['annotations', { tags: ['a'] }],
			['annotations', { effect: 'read', idempotent: true }],
			['annotations', {}],
			['cli', { routes: [() => 'read'] }],
			['errors', Array(1)],
			['errors', Object.assign([], { extra: true })],
		] as const) {
			expect(() => defineCommandSpec({ ...options, [field]: value } as never)).toThrow(
				expect.objectContaining({
					_tag: 'CommandConfigError',
					details: expect.objectContaining({ field }),
				}),
			)
		}
	})

	it('definePluginCommands rejects class constructors and forged objects, accepting only PluginRef with eager frozen definition', () => {
		@Plugin()
		class Owner extends BasePlugin {}
		const ref = localPluginRef(Owner)
		const forged = { definition: Owner.definitionAddress() }
		const forgedMethod = { definitionAddress: () => Owner.definitionAddress() }

		for (const invalid of [
			Owner,
			forged,
			Object.freeze({ ...forged }),
			forgedMethod,
			Object.freeze({ ...forgedMethod }),
			null,
			undefined,
			{},
		]) {
			expect(() => definePluginCommands(invalid as never, { read: valueSpec })).toThrow(
				expect.objectContaining({
					_tag: 'CommandConfigError',
					message: expect.stringContaining('PluginRef'),
				}),
			)
		}

		const defs = definePluginCommands(ref, { nested: { read: valueSpec } })
		expect(defs.nested.read.definition).toEqual(Owner.definitionAddress())
		expect(defs.nested.read.name).toBe('nested.read')
		expect(Object.isFrozen(defs)).toBe(true)
		expect(Object.isFrozen(defs.nested)).toBe(true)
		expect(Object.isFrozen(defs.nested.read)).toBe(true)
		expect(Object.isFrozen(defs.nested.read.definition)).toBe(true)
	})

	it('classifies unreadable trusted context, removed deadlineMs, and execution faults as InternalCommandError', async () => {
		await using host = createCommandsHost()
		@Plugin()
		class ValueOwner extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(valueDefs.read, () => Result.ok({ value: 'ready' }))
			}
		}
		const valueDefs = definePluginCommands(localPluginRef(ValueOwner), { read: valueSpec })
		const descriptor = describeCommand(valueDefs.read)
		expect(descriptor.name).toBe('read')
		expect(Object.isFrozen(descriptor.inputSchema)).toBe(true)
		expect(describeCommand(valueDefs.read)).toBe(descriptor)
		await host.start(ValueOwner)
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
		await expect(
			host.ctx
				.service(Commands)
				// @ts-expect-error deadlineMs is removed from HostCommandCallOptions.
				.execute(valueDefs.read, {}, { deadlineMs: Date.now() + 1000 }),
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
		await using host = createCommandsHost({ onInvoke })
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
		const defs = definePluginCommands(localPluginRef(CallerCommands), {
			report: {
				read: defineCommandSpec({
					description: 'Identify the reader',
					input: Type.Object({ mode: Type.String() }),
					output: Type.String(),
					annotations: { effect: 'read' },
					context: { reader: readerKey },
				}),
			},
		})
		await host.start(CallerCommands)
		const catalog = host.ctx.service(Commands)
		const target = { definition: CallerCommands.definitionAddress(), name: 'report.read' }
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

	it('aborts and drains owner commands before the plugin stop hook', async () => {
		await using host = createCommandsHost()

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
		const defs = definePluginCommands(localPluginRef(LongCommandOwner), {
			owner: {
				long: {
					run: defineCommandSpec({
						description: 'Run until the owner stops.',
						input: Type.Object({}),
						output: Type.Null(),
						annotations: { effect: 'write' },
					}),
				},
			},
		})

		await host.start(LongCommandOwner)
		const pending = host.ctx
			.service(Commands)
			.execute({ definition: LongCommandOwner.definitionAddress(), name: 'owner.long.run' }, {})
		await didStart
		await host.remove(LongCommandOwner).commit()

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

	it('keeps calls independent of synchronous and asynchronous observer failures', async () => {
		const phases: string[] = []
		await using host = createCommandsHost({
			onInvoke(event) {
				phases.push(event.phase)
				if (event.phase === 'start') throw new Error('start observer failed')
				return Promise.reject(new Error('finish observer failed'))
			},
		})
		@Plugin()
		class Observed extends BasePlugin {
			override init() {
				this.ctx.service(Commands).register(defs.read, () => Result.ok({ value: 'live' }))
			}
		}
		const defs = definePluginCommands(localPluginRef(Observed), { read: valueSpec })
		await host.start(Observed)
		const directory = host.ctx.service(Commands)
		const selected = directory.capture(defs.read).unwrap()
		await expect(selected.execute({})).resolves.toEqual(Result.ok({ value: 'live' }))
		expect(phases).toEqual(['start', 'finish'])
	})

	it('publishes stable catalog snapshots across command registration and owner removal', async () => {
		await using host = createCommandsHost()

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
		const defs = definePluginCommands(localPluginRef(ObservedCommandOwner), {
			owner: { observed: { get: valueSpec } },
		})

		await host.start(ObservedCommandOwner)
		expect(catalog.snapshot().descriptors.map(({ name }) => name)).toEqual(['owner.observed.get'])
		await expect(
			catalog.execute(
				{ definition: ObservedCommandOwner.definitionAddress(), name: 'owner.observed.get' },
				{},
			),
		).resolves.toEqual(Result.ok({ value: 'observed' }))
		expect(catalog.snapshot().revision).toBe(initial.revision + 1)
		await host.remove(ObservedCommandOwner).commit()

		expect(catalog.snapshot().descriptors).toEqual([])
		await expect(
			catalog.execute(
				{ definition: ObservedCommandOwner.definitionAddress(), name: 'owner.observed.get' },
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
		await using host = createCommandsHost(undefined, () => ({
			async prepareCommit({ started }) {
				if (started.length === 0) return
				prepared.resolve()
				await publish.promise
			},
		}))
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
		const defs = definePluginCommands(localPluginRef(Forecast), {
			forecast: valueSpec,
			withdrawn: valueSpec,
		})
		host.add(Forecast)
		const commit = host.commit()
		const target = { definition: Forecast.definitionAddress(), name: 'forecast' }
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
		await using host = createCommandsHost()
		const catalog = host.ctx.service(Commands)
		let rejection: unknown
		@Plugin()
		class RegionalForecast extends BasePlugin {
			static readonly forkable = true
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
		const regionalDefs = definePluginCommands(localPluginRef(RegionalForecast), {
			forecast: valueSpec,
		})
		@Plugin()
		class Duplicate extends BasePlugin {
			override init() {
				const owned = this.ctx.service(Commands)
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'first' }))
				owned.register(duplicateDefs.forecast, () => Result.ok({ value: 'duplicate' }))
			}
		}
		const duplicateDefs = definePluginCommands(localPluginRef(Duplicate), { forecast: valueSpec })
		host.add([RegionalForecast, Duplicate])
		host.fork(RegionalForecast, 'east')
		await host.commitAllowFail()
		expect(rejection).toMatchObject({
			_tag: 'CommandConfigError',
			message: expect.stringContaining('default Plugin node'),
		})
		expect(host.isRunning(Duplicate)).toBe(false)
		expect(
			catalog.snapshot().descriptors.map(({ definition, name }) => ({ definition, name })),
		).toEqual([{ definition: RegionalForecast.definitionAddress(), name: 'forecast' }])
		expect(await catalog.execute(regionalDefs.forecast, {})).toEqual(
			Result.ok({ value: 'default' }),
		)
	})

	it('rejects stale definitions after a replacement and isolates their disposers', async () => {
		await using host = createCommandsHost()

		let retained!: Disposable
		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV1 extends BasePlugin {
			override init() {
				retained = this.ctx
					.service(Commands)
					.register(firstDefs.example.value, { get: () => Result.ok({ value: 'v1' }) })
			}
		}
		const firstDefs = definePluginCommands(
			localPluginRef(CommandOwnerV1, 'command-owner-generation'),
			{
				example: { value: { get: valueSpec } },
			},
		)

		@Plugin({ displayName: 'CommandOwner' })
		class CommandOwnerV2 extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(secondDefs.example.value.get, () => Result.ok({ value: 'v2' }))
			}
		}
		const secondDefs = definePluginCommands(
			localPluginRef(CommandOwnerV2, 'command-owner-generation'),
			{
				example: {
					value: {
						get: defineCommandSpec({
							description: valueSpec.description,
							input: valueSpec.input,
							output: valueSpec.output,
							annotations: valueSpec.annotations,
						}),
					},
				},
			},
		)

		const api = defineCommandApi({ owner: { get: firstDefs.example.value.get } })
		const gateway = await createCommandGateway(api)
		using rpc = createCommandClient<typeof api>(
			new RpcStub(openCapnwebSession(gateway, host.ctx.service(Commands))),
		)
		const catalog = host.ctx.service(Commands)
		const target = { definition: CommandOwnerV1.definitionAddress(), name: 'example.value.get' }
		expect(catalog.capture(target)).toMatchObject({
			status: 'error',
			error: { _tag: 'CommandNotFoundError' },
		})
		await host.start(CommandOwnerV1)
		const before = catalog.snapshot()
		const original = catalog.capture(target).unwrap()
		expect(original.current).toBe(true)
		expect(Object.isFrozen(original)).toBe(true)
		await expect(original.execute({})).resolves.toEqual(Result.ok({ value: 'v1' }))
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.definitionAddress(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: { value: 'v1' },
		})

		await expect(rpc.invoke('owner.get', {})).resolves.toMatchObject({ value: 'v1' })

		await host.replace(CommandOwnerV1, CommandOwnerV2).commit()
		// Identical schemas deliberately don't invalidate the discovery cache.
		expect(catalog.snapshot()).toBe(before)
		expect(original.current).toBe(false)
		await expect(original.execute({})).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
		})
		const fresh = catalog.capture(before.descriptors[0]!).unwrap()
		expect(fresh.current).toBe(true)
		await expect(fresh.execute({})).resolves.toEqual(Result.ok({ value: 'v2' }))
		await expect(rpc.invoke('owner.get', {})).rejects.toMatchObject({
			commandFailure: { _tag: 'PublicationGoneError' },
		})
		expect(catalog.capture(firstDefs.example.value.get)).toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})
		await expect(catalog.execute(firstDefs.example.value.get, {})).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
		})
		await expect(catalog.execute(secondDefs.example.value.get, {})).resolves.toEqual(
			Result.ok({ value: 'v2' }),
		)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.definitionAddress(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: { value: 'v2' },
		})
		retained[Symbol.dispose]()
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerV1.definitionAddress(), name: 'example.value.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: { value: 'v2' },
		})

		await host.remove(CommandOwnerV2).commit()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'example.value.get'),
		).toBe(false)
	})

	it('capture(def) distinguishes CommandNotFoundError vs PublicationGoneError, enforces static types, and invalidates on same-schema re-registration and explicit dispose', async () => {
		await using host = createCommandsHost()

		class ResourceLocked extends TaggedError('resource_locked')<{
			readonly message: string
			readonly until: number
		}> {
			override readonly name = 'ResourceLocked'
			readonly code = 'resource_locked'
		}

		const actorKey = defineCallContext<string>('capture.actor')
		const sharedSpec = defineCommandSpec({
			description: 'Read a protected item.',
			input: Type.Object({ id: Type.String() }),
			output: Type.Object({ text: Type.String() }),
			annotations: { effect: 'read' },
			context: { actor: actorKey },
			errors: [ResourceLocked],
		})
		const altSpec = defineCommandSpec({
			description: 'Read a protected item.',
			input: Type.Object({ id: Type.String() }),
			output: Type.Object({ text: Type.String() }),
			annotations: { effect: 'read' },
			context: { actor: actorKey },
			errors: [ResourceLocked],
		})
		const ephemeralSpec = defineCommandSpec({
			description: 'Ephemeral probe.',
			input: Type.Object({}),
			output: Type.String(),
			annotations: { effect: 'read' },
		})

		let disposeEphemeral!: () => void

		@Plugin({ displayName: 'CaptureOwner' })
		class CaptureOwnerV1 extends BasePlugin {
			override init() {
				const svc = this.ctx.service(Commands)
				svc.register(sharedDefs.read, ({ id }, { actor }) =>
					id === 'locked'
						? Result.err(new ResourceLocked({ message: 'Locked', until: 60 }))
						: Result.ok({ text: `v1:${actor}:${id}` }),
				)
				const ephemeralReg = svc.register(sharedDefs.ephemeral, () => Result.ok('alive'))
				disposeEphemeral = () => ephemeralReg[Symbol.dispose]()
			}
		}
		const refV1 = localPluginRef(CaptureOwnerV1, 'capture-owner-same-spec')
		const sharedDefs = definePluginCommands(refV1, {
			read: sharedSpec,
			ephemeral: ephemeralSpec,
		})
		const altDefs = definePluginCommands(refV1, {
			read: altSpec,
		})

		@Plugin({ displayName: 'CaptureOwner' })
		class CaptureOwnerV2 extends BasePlugin {
			override init() {
				// Re-registers the exact same CommandDef / sharedSpec on the replacement generation.
				this.ctx
					.service(Commands)
					.register(sharedDefs.read, ({ id }, { actor }) =>
						Result.ok({ text: `v2:${actor}:${id}` }),
					)
			}
		}
		lowerLocalPlugin(CaptureOwnerV2, 'capture-owner-same-spec')

		const catalog = host.ctx.service(Commands)

		// Before start -> CommandNotFoundError
		expect(catalog.capture(sharedDefs.read)).toMatchObject({
			status: 'error',
			error: { _tag: 'CommandNotFoundError' },
		})

		await host.start(CaptureOwnerV1)

		// Different spec at same definition + name -> PublicationGoneError (not CommandNotFoundError)
		expect(catalog.capture(altDefs.read)).toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})

		const captured = catalog.capture(sharedDefs.read).unwrap()
		expect(captured.current).toBe(true)
		expect(captured.descriptor.errorReasons).toEqual(['resource_locked'])

		const callCtx = { context: [actorKey.of('alice')] } as const
		const ok = await captured.execute({ id: 'item-1' }, callCtx)
		expect(ok).toEqual(Result.ok({ text: 'v1:alice:item-1' }))
		if (ok.isOk()) {
			expectTypeOf(ok.value).toEqualTypeOf<{ readonly text: string }>()
		} else {
			expectTypeOf(ok.error).toEqualTypeOf<CommandFailure | ResourceLocked>()
		}

		const locked = await captured.execute({ id: 'locked' }, callCtx)
		expect(locked.isErr() && locked.error).toBeInstanceOf(ResourceLocked)
		expect(locked).toMatchObject({
			status: 'error',
			error: { _tag: 'resource_locked', until: 60 },
		})

		// Static type enforcement on StaticCommandPublication.execute
		if (false as boolean) {
			// @ts-expect-error Wrong input property type.
			void captured.execute({ id: 123 }, callCtx)
			// @ts-expect-error Missing required context entry.
			void captured.execute({ id: 'item-1' })
		}

		// Explicit disposal invalidates captured StaticCommandPublication immediately
		const ephemeral = catalog.capture(sharedDefs.ephemeral).unwrap()
		expect(ephemeral.current).toBe(true)
		await expect(ephemeral.execute({})).resolves.toEqual(Result.ok('alive'))
		disposeEphemeral()
		expect(ephemeral.current).toBe(false)
		await expect(ephemeral.execute({})).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})
		expect(catalog.capture(sharedDefs.ephemeral)).toMatchObject({
			status: 'error',
			error: { _tag: 'CommandNotFoundError' },
		})

		// Same-schema & same-spec re-registration invalidates prior Member identity
		const beforeSnapshot = catalog.snapshot()
		await host.replace(CaptureOwnerV1, CaptureOwnerV2).commit()
		expect(catalog.snapshot()).toBe(beforeSnapshot)
		expect(captured.current).toBe(false)
		await expect(captured.execute({ id: 'item-1' }, callCtx)).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'PublicationGoneError' },
		})

		const recaptured = catalog.capture(sharedDefs.read).unwrap()
		expect(recaptured.current).toBe(true)
		await expect(recaptured.execute({ id: 'item-1' }, callCtx)).resolves.toEqual(
			Result.ok({ text: 'v2:alice:item-1' }),
		)
	})

	it('manual disposal withdraws a command without cancelling entered work', async () => {
		await using host = createCommandsHost()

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
		const defs = definePluginCommands(localPluginRef(ManualCommandOwner), {
			owner: {
				manual: {
					dispose: defineCommandSpec({
						description: 'Run until its manual registration is disposed.',
						input: Type.Object({}),
						output: Type.Object({ completed: Type.Boolean() }),
						annotations: { effect: 'write' },
					}),
					sibling: valueSpec,
				},
			},
		})

		await host.start(ManualCommandOwner)
		const catalog = host.ctx.service(Commands)
		const ref = catalog
			.capture({
				definition: ManualCommandOwner.definitionAddress(),
				name: 'owner.manual.dispose',
			})
			.unwrap()
		const pending = ref.execute({})
		await didStart

		disposeManual()
		expect(ref.current).toBe(false)
		await expect(ref.execute({})).resolves.toMatchObject({
			error: { _tag: 'PublicationGoneError' },
		})
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.manual.dispose'),
		).toBe(false)
		await expect(
			host.ctx
				.service(Commands)
				.execute(
					{ definition: ManualCommandOwner.definitionAddress(), name: 'owner.manual.dispose' },
					{},
				),
		).resolves.toMatchObject({
			status: 'error',
			error: { _tag: 'CommandNotFoundError' },
		})
		await expect(
			host.ctx
				.service(Commands)
				.execute(
					{ definition: ManualCommandOwner.definitionAddress(), name: 'owner.manual.sibling' },
					{},
				),
		).resolves.toMatchObject({
			status: 'ok',
			value: { value: 'live' },
		})

		release()
		await expect(pending).resolves.toMatchObject({ status: 'ok', value: { completed: true } })
	})

	it('identifies the definition, member, schema and nested field of an invalid definition', async () => {
		await using host = createCommandsHost()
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
		const defs = definePluginCommands(localPluginRef(Broken), {
			forecast: defineCommandSpec({
				description: 'Invalid forecast.',
				input: Type.Object({}),
				output: Type.Object({ city: Type.String({ customKeyword: true }) }),
				annotations: { effect: 'read' },
			}),
		})
		host.add(Broken)
		await host.commitAllowFail()
		expect(failure).toMatchObject({
			_tag: 'CommandConfigError',
			details: {
				definition: formatPluginDefinitionReference(Broken.definitionAddress()),
				command: 'forecast',
				field: 'output',
				path: ['properties', 'city', 'customKeyword'],
			},
		})
		expect(host.ctx.service(Commands).snapshot().descriptors).toEqual([])
	})

	it('rolls back registrations when plugin startup fails', async () => {
		await using host = createCommandsHost()

		@Plugin({ displayName: 'BrokenCommandOwner' })
		class BrokenCommandOwner extends BasePlugin {
			override init() {
				this.ctx
					.service(Commands)
					.register(defs.example.value.get, () => Result.ok({ value: 'broken' }))
				throw new Error('startup failed')
			}
		}
		const defs = definePluginCommands(localPluginRef(BrokenCommandOwner), {
			example: { value: { get: valueSpec } },
		})

		host.add(BrokenCommandOwner)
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
		await using host = createCommandsHost()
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
		const batchRef = localPluginRef(BatchOwner)
		const conflicting = definePluginCommands(batchRef, {
			partial: valueSpec,
			existing: valueSpec,
		})
		const group = definePluginCommands(batchRef, {
			partial: defineCommandSpec({
				description: 'Increment a count.',
				input: Type.Object({ count: Type.Integer() }),
				output: Type.Integer(),
				annotations: { effect: 'read' },
			}),
			other: valueSpec,
		})
		await host.start(BatchOwner)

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
		await using host = createCommandsHost()

		@Plugin({ displayName: 'CommandOwnerA' })
		class CommandOwnerA extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(aDefs.owner.a.get, () => Result.ok({ value: 'a' }))
			}
		}
		const aDefs = definePluginCommands(localPluginRef(CommandOwnerA), {
			owner: { a: { get: valueSpec } },
		})

		@Plugin({ displayName: 'CommandOwnerB' })
		class CommandOwnerB extends BasePlugin {
			override async init() {
				const commandService = this.ctx.service(Commands)
				await Promise.resolve()
				commandService.register(bDefs.owner.b.get, () => Result.ok({ value: 'b' }))
			}
		}
		const bDefs = definePluginCommands(localPluginRef(CommandOwnerB), {
			owner: { b: { get: valueSpec } },
		})

		await host.add([CommandOwnerA, CommandOwnerB]).commit()

		expect(host.require(CommandOwnerA).ctx.service(Commands)).not.toBe(
			host.require(CommandOwnerB).ctx.service(Commands),
		)
		await host.remove(CommandOwnerA).commit()
		expect(
			host.ctx
				.service(Commands)
				.snapshot()
				.descriptors.some(({ name }) => name === 'owner.a.get'),
		).toBe(false)
		await expect(
			host.ctx
				.service(Commands)
				.execute({ definition: CommandOwnerB.definitionAddress(), name: 'owner.b.get' }, {}),
		).resolves.toMatchObject({
			status: 'ok',
			value: { value: 'b' },
		})
	})

	it('keeps empty publications out of the catalog and reports only committed revisions', async () => {
		const prepared = Promise.withResolvers<void>()
		const publish = Promise.withResolvers<void>()
		const onInvoke = vi.fn()
		await using host = createCommandsHost({ onInvoke }, () => ({
			async prepareCommit({ started }) {
				if (started.length === 0) return
				prepared.resolve()
				await publish.promise
			},
		}))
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
		const defs = definePluginCommands(localPluginRef(Volatile), { value: valueSpec })
		host.add(Volatile)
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

	it('exposes Commands as an abstract all-access service without .ctx leak and re-exports Result/AnyTaggedError', async () => {
		expect(Result).toBe(CoreResult)
		expect(Commands.access).toBe('all')
		expectTypeOf<typeof Commands.access>().toEqualTypeOf<'all'>()
		expectTypeOf<ServiceAccessOf<Commands>>().toEqualTypeOf<'all'>()
		expectTypeOf(defineServiceRef<Commands>).returns.toEqualTypeOf<ServiceRef<Commands, 'all'>>()
		expect(() => new (Commands as unknown as new () => Commands)()).toThrow(TypeError)

		await using host = createCommandsHost()
		@Plugin()
		class Inspector extends BasePlugin {
			override init(_init: PluginInit) {
				this.ctx.service(Commands).register(defs.read, () => Result.ok({ value: 'ok' }))
			}
		}
		const defs = definePluginCommands(localPluginRef(Inspector), { read: valueSpec })
		await host.start(Inspector)

		const rootView = host.ctx.service(Commands)
		const pluginView = host.require(Inspector).ctx.service(Commands)
		expect(rootView).toBeInstanceOf(Commands)
		expect(pluginView).toBeInstanceOf(Commands)
		expect('ctx' in rootView).toBe(false)
		expect('ctx' in pluginView).toBe(false)

		const checkTypes = (root: RootContext, owner: PluginContext) => {
			const rootCommands = root.service(Commands)
			const ownerCommands = owner.service(Commands)
			expectTypeOf(rootCommands).toEqualTypeOf<Commands>()
			expectTypeOf(ownerCommands).toEqualTypeOf<Commands>()
			const dynamicResult = rootCommands.execute(
				{ definition: Inspector, name: 'read' } satisfies CommandTarget,
				{},
			)
			expectTypeOf(dynamicResult).toEqualTypeOf<Promise<Result<unknown, AnyTaggedError>>>()
			// @ts-expect-error Commands is an abstract service declaration and cannot be constructed.
			void new Commands()
			// @ts-expect-error Commands does not expose internal ctx.
			void ownerCommands.ctx
		}
		void checkTypes
	})

	it('enforces the init() registration window across Plugin constructors, Parts, and post-init calls', async () => {
		await using host = createCommandsHost()
		let ctorError: unknown
		let partCtorError: unknown

		@Plugin()
		class CtorRegister extends BasePlugin {
			constructor() {
				super()
				try {
					this.ctx.service(Commands).register(ctorDefs.read, () => Result.ok({ value: 'early' }))
				} catch (error) {
					ctorError = error
					throw error
				}
			}
		}
		const ctorDefs = definePluginCommands(localPluginRef(CtorRegister), { read: valueSpec })

		class HealthPart extends PluginPart<HostWithPart> {
			constructor() {
				super()
				try {
					this.ctx
						.service(Commands)
						.register(hostPartDefs.partRead, () => Result.ok({ value: 'part-early' }))
				} catch (error) {
					partCtorError = error
				}
			}

			protected override init() {
				this.ctx
					.service(Commands)
					.register(hostPartDefs.partRead, () => Result.ok({ value: 'part' }))
			}

			registerLate() {
				this.ctx
					.service(Commands)
					.register(hostPartDefs.partRead, () => Result.ok({ value: 'late' }))
			}
		}

		@Plugin()
		class HostWithPart extends BasePlugin {
			readonly health = (() => {
				const use = this.$use
				return use.part(HealthPart)
			})()

			protected override init() {
				this.ctx
					.service(Commands)
					.register(hostPartDefs.ownerRead, () => Result.ok({ value: 'owner' }))
			}
		}
		const hostPartDefs = definePluginCommands(localPluginRef(HostWithPart), {
			ownerRead: valueSpec,
			partRead: valueSpec,
		})
		__setPluginParts(HostWithPart, {
			abiVersion: PLUGIN_LOWERING_ABI_VERSION,
			occurrences: [{ fieldName: 'health', Part: HealthPart }],
		})

		host.add([CtorRegister, HostWithPart])
		await host.commitAllowFail()

		expect(host.isRunning(CtorRegister)).toBe(false)
		expect(ctorError).toMatchObject({
			_tag: 'CommandConfigError',
			message: expect.stringContaining('init()'),
		})
		expect(partCtorError).toMatchObject({
			_tag: 'CommandConfigError',
			message: expect.stringContaining('init()'),
		})
		expect(host.isRunning(HostWithPart)).toBe(true)

		const catalog = host.ctx.service(Commands)
		await expect(catalog.execute(hostPartDefs.ownerRead, {})).resolves.toEqual(
			Result.ok({ value: 'owner' }),
		)
		await expect(catalog.execute(hostPartDefs.partRead, {})).resolves.toEqual(
			Result.ok({ value: 'part' }),
		)

		expect(() => host.require(HostWithPart).health.registerLate()).toThrow(/init\(\)/)
	})

	it('rejects unowned CommandSpecTree and raw CommandSpec registrations at compile time and runtime', async () => {
		await using host = createCommandsHost()
		const errors: unknown[] = []

		@Plugin()
		class OwnedOnly extends BasePlugin {
			protected override init() {
				const svc = this.ctx.service(Commands)
				const unownedTree = { read: valueSpec }
				for (const attempt of [
					() =>
						// @ts-expect-error Unowned CommandSpecTree overload was removed.
						svc.register(unownedTree, { read: () => Result.ok({ value: 'raw' }) }),
					() =>
						svc.register(
							unownedTree,
							{ read: () => Result.ok({ value: 'prefixed' }) },
							// @ts-expect-error Unowned CommandSpecTree with prefix overload was removed.
							{ prefix: 'legacy' },
						),
					() =>
						// @ts-expect-error Raw CommandSpec must be owned via definePluginCommands().
						svc.register(valueSpec, () => Result.ok({ value: 'spec' })),
					() =>
						(svc.register as (...args: unknown[]) => Disposable)(
							ownedDefs,
							{ read: () => Result.ok({ value: 'ok' }) },
							{ prefix: 'extra' },
						),
				]) {
					try {
						attempt()
					} catch (error) {
						errors.push(error)
					}
				}
				svc.register(ownedDefs, { read: () => Result.ok({ value: 'owned' }) })
			}
		}
		const ownedDefs = definePluginCommands(localPluginRef(OwnedOnly), { read: valueSpec })

		await host.start(OwnedOnly)
		expect(errors).toHaveLength(4)
		for (const error of errors) {
			expect(error).toMatchObject({ _tag: 'CommandConfigError' })
		}
		await expect(host.ctx.service(Commands).execute(ownedDefs.read, {})).resolves.toEqual(
			Result.ok({ value: 'owned' }),
		)
	})

	it('normalizes PluginDefinitionTarget inputs in capture() and execute() and fails closed on detached targets', async () => {
		await using host = createCommandsHost()

		@Plugin()
		class TargetOwner extends BasePlugin {
			static readonly forkable = true

			protected override init() {
				this.ctx.service(Commands).register(defs.read, () => Result.ok({ value: 'targeted' }))
			}
		}
		const ownerRef = localPluginRef(TargetOwner)
		const defs = definePluginCommands(ownerRef, { read: valueSpec })
		await host.start(TargetOwner)

		const catalog = host.ctx.service(Commands)
		const east = TargetOwner.fork('east')
		const descriptor = catalog.snapshot().descriptors[0]!

		const targets: readonly CommandTarget[] = [
			{ definition: TargetOwner, name: 'read' },
			{ definition: east, name: 'read' },
			{ definition: ownerRef, name: 'read' },
			{ definition: TargetOwner.definitionAddress(), name: 'read' },
			{ definition: TargetOwner.nodeAddress(), name: 'read' },
			{ definition: east.nodeAddress(), name: 'read' },
			descriptor,
		]

		for (const target of targets) {
			const captured = catalog.capture(target).unwrap()
			expect(captured.current).toBe(true)
			expect(captured.descriptor.definition).toEqual(TargetOwner.definitionAddress())
			await expect(captured.execute({})).resolves.toEqual(Result.ok({ value: 'targeted' }))
			await expect(catalog.execute(target, {})).resolves.toEqual(Result.ok({ value: 'targeted' }))
		}

		const copiedFork = { ...east } as unknown as typeof east
		expect(() => catalog.capture({ definition: copiedFork, name: 'read' })).toThrow(
			DetachedPluginTargetError,
		)
		await expect(catalog.execute({ definition: copiedFork, name: 'read' }, {})).rejects.toThrow(
			DetachedPluginTargetError,
		)
	})

	it('validates commands(options?) strictly for plain objects, unknown keys, and accessor properties', () => {
		expect(() => commands()).not.toThrow()
		expect(() => commands({})).not.toThrow()
		expect(() => commands(Object.create(null) as CommandsOptions)).not.toThrow()
		expect(() => commands({ onInvoke: () => {} })).not.toThrow()
		expect(() => commands({ onInvoke: undefined })).not.toThrow()

		for (const invalid of [null, [], 'invalid', 42, new Date(), new Map()] as readonly unknown[]) {
			expect(() => commands(invalid as never)).toThrow(TypeError)
		}

		expect(() => commands({ unknownKey: true } as never)).toThrow(/Unknown commands\(\) option/)
		expect(() => commands({ [Symbol('extra')]: true } as never)).toThrow(
			/Unknown commands\(\) option/,
		)
		expect(() => commands({ onInvoke: 'not-a-fn' } as never)).toThrow(TypeError)

		const getter = vi.fn(() => () => {})
		const withGetter = Object.defineProperty({}, 'onInvoke', {
			enumerable: true,
			get: getter,
		})
		expect(() => commands(withGetter as never)).toThrow(TypeError)
		expect(getter).not.toHaveBeenCalled()
	})
})
