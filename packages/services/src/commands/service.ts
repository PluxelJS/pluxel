import {
	formatPluginNodeReference,
	pluginDefinitionAddressEqual,
	pluginNodeAddressEqual,
	type Context,
	type PluginNodeAddress,
} from '@pluxel/core'
import type { AnyTaggedError } from '@pluxel/core/better-result'
import {
	enterOwnerInvocation,
	isPluginInitializing,
	ownerInvocationLifetime,
} from '@pluxel/core/internal'
import {
	CommandError,
	InternalCommandError,
	PublicationGoneError,
	Result,
	type CommandFailure,
	type Infer,
	type ObjectSchema,
	type Schema,
	type Wire,
} from '@pluxel/commands'
import { linkAbortSignals, type ReadonlyWire } from '@pluxel/commands/internal'
import type {
	CommandCatalogSnapshot,
	CommandDirectory,
	CommandTarget,
	HostCommandDescriptor,
} from './directory'
import {
	contextGetter,
	executeWithContext,
	readCommandCall,
	requireContexts,
	type CommandHandlerContext,
	type ContextCallArgs,
	type ContextSpec,
	type HostCommandCall,
	type HostCommandContext,
} from './context'
import {
	isCommandGroup,
	readCommandDefinition,
	type AnyCommandDef,
	type CommandDef,
	type CommandGroup,
} from './definition'
import { pinOwnerContext } from '../internal/owner-view'

export type CommandInvocationEvent = {
	readonly node: PluginNodeAddress
	readonly name: string
	readonly get: HostCommandContext['get']
} & (
	| { readonly phase: 'start' }
	| { readonly phase: 'finish'; readonly durationMs: number; readonly outcome: string }
)

export type HostCommandRegistration<
	Input,
	Output,
	C extends ContextSpec = {},
	E extends AnyTaggedError = never,
> = Disposable & {
	readonly name: string
	readonly descriptor: HostCommandDescriptor
	dispose(): void
	execute(input: Input, ...call: ContextCallArgs<C>): Promise<Result<Output, CommandFailure | E>>
}

type CommandHandler<
	I extends ObjectSchema,
	O extends Schema,
	C extends ContextSpec,
	E extends AnyTaggedError,
> = (
	input: Infer<I>,
	context: CommandHandlerContext<C>,
) =>
	| Result<ReadonlyWire<Wire<O>>, CommandFailure | E>
	| Promise<Result<ReadonlyWire<Wire<O>>, CommandFailure | E>>

type GroupHandlers<G extends CommandGroup> = {
	readonly [K in keyof G & string]: G[K] extends CommandDef<infer I, infer O, infer C, infer E>
		? CommandHandler<I, O, C, E>
		: never
}

export type HostCommandRegistrations<G extends CommandGroup> = {
	readonly [K in keyof G & string]: G[K] extends CommandDef<infer I, infer O, infer C, infer E>
		? HostCommandRegistration<Wire<I>, ReadonlyWire<Wire<O>>, C, E>
		: never
} & Disposable & { dispose(): void }

export class CommandsService {
	readonly #directory: CommandDirectory

	constructor(
		public readonly ctx: Context,
		directory: CommandDirectory,
		private readonly observeInvocation?: (event: CommandInvocationEvent) => void,
	) {
		pinOwnerContext(this, ctx)
		this.#directory = directory
	}

	register<
		I extends ObjectSchema,
		O extends Schema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		definition: CommandDef<I, O, C, E>,
		execute: CommandHandler<NoInfer<I>, NoInfer<O>, NoInfer<C>, NoInfer<E>>,
	): HostCommandRegistration<Wire<I>, ReadonlyWire<Wire<O>>, C, E>
	register<G extends CommandGroup>(
		definitions: G,
		handlers: GroupHandlers<NoInfer<G>>,
	): HostCommandRegistrations<G>
	register(definition: AnyCommandDef | CommandGroup, binding: unknown): Disposable {
		const owner = this.ctx
		if (!owner.pluginInfo || !isPluginInitializing(owner))
			throw new CommandError('COMMAND_CONFIG', 'Register commands during Plugin or Part init()')
		if (!isCommandGroup(definition))
			return this.#bind(definition, binding, owner.pluginInfo.nodeAddress)
		if (!binding || typeof binding !== 'object' || Array.isArray(binding))
			throw new CommandError('COMMAND_CONFIG', 'Expected command handlers keyed by command ID')
		for (const key of Reflect.ownKeys(binding)) {
			if (!Object.hasOwn(definition, key))
				throw new CommandError('COMMAND_CONFIG', `Unknown handler for command ${String(key)}`)
		}
		const handles: Record<
			string,
			HostCommandRegistration<unknown, unknown, {}, AnyTaggedError>
		> = Object.create(null)
		const registered: Disposable[] = []
		const dispose = () => {
			for (const handle of registered) handle[Symbol.dispose]()
		}
		try {
			for (const [name, member] of Object.entries(definition)) {
				const handler = Object.getOwnPropertyDescriptor(binding, name)?.value
				const handle = this.#bind(member, handler, owner.pluginInfo.nodeAddress)
				handles[name] = handle
				registered.push(handle)
			}
		} catch (error) {
			dispose()
			throw error
		}
		return Object.freeze(Object.assign(handles, { dispose, [Symbol.dispose]: dispose }))
	}

	#bind(definition: AnyCommandDef, binding: unknown, node: PluginNodeAddress) {
		const metadata = readCommandDefinition(definition)
		if (!metadata)
			throw new CommandError('COMMAND_CONFIG', 'Register a command from defineCommands.plugin()')
		if (
			!pluginDefinitionAddressEqual(definition.definition, node.definition) ||
			(metadata.selectedNode !== undefined && !pluginNodeAddressEqual(metadata.selectedNode, node))
		)
			throw new CommandError('COMMAND_CONFIG', 'Register commands on their owning Plugin node', {
				details: { node: formatPluginNodeReference(node), command: definition.name },
			})
		if (typeof binding !== 'function')
			throw new CommandError(
				'COMMAND_CONFIG',
				`Expected a handler for command ${definition.name}`,
				{
					details: { command: definition.name, field: 'execute' },
				},
			)

		const execute = binding as (input: unknown, context: HostCommandContext) => unknown
		const owner = this.ctx
		const plan = metadata.source.plan(node)
		const descriptor = Object.freeze({ ...plan.descriptor, node })
		const lifetime = ownerInvocationLifetime(owner)
		const observe = this.observeInvocation
		const gone = () =>
			Result.err(
				new PublicationGoneError({
					message: `Command ${descriptor.name} is no longer available`,
				}),
			)
		async function invoke(input: unknown, options: HostCommandCall = {}) {
			if (lifetime.closed || !registration.published()) return gone()
			try {
				const { signal, deadlineMs, cli, values } = readCommandCall(options)
				if (lifetime.closed || !registration.published()) return gone()
				const lease = enterOwnerInvocation(owner)
				let linked: ReturnType<typeof linkAbortSignals> | undefined
				try {
					const signals = [lease.signal, signal]
					for (const entry of values) {
						if (entry.options.signal) signals.push(entry.options.signal(entry.value))
					}
					linked = linkAbortSignals(...signals)
					const run = { signal: linked.signal!, deadlineMs, cli }
					const dispatch = () =>
						requireContexts(plan.fields, values) ??
						plan.invoke(input, run, (decoded, execution) =>
							executeWithContext(plan.fields, values, execution, (ctx) => execute(decoded, ctx)),
						)
					if (!observe) return await dispatch()
					const facts = { node, name: descriptor.name, get: contextGetter(values) }
					const start = performance.now()
					observe(Object.freeze({ ...facts, phase: 'start' }))
					let outcome = 'InternalCommandError'
					try {
						const result = await dispatch()
						outcome = result.isOk() ? 'ok' : result.error._tag
						return result
					} finally {
						observe(
							Object.freeze({
								...facts,
								phase: 'finish',
								durationMs: performance.now() - start,
								outcome,
							}),
						)
					}
				} finally {
					linked?.dispose()
					lease.dispose()
				}
			} catch (cause) {
				return Result.err(new InternalCommandError({ message: 'Command invocation failed', cause }))
			}
		}
		const registration = this.#directory.register(owner, {
			descriptor,
			definition: metadata.source,
			execute: invoke,
		})
		return Object.freeze({
			name: descriptor.name,
			descriptor,
			dispose: registration.dispose,
			[Symbol.dispose]: registration.dispose,
			execute: invoke,
		})
	}

	snapshot(): CommandCatalogSnapshot {
		return this.#directory.snapshot()
	}
	subscribe(listener: (revision: number) => void | Promise<void>): () => void {
		return this.#directory.subscribe(listener)
	}
	execute<
		I extends ObjectSchema,
		O extends Schema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		target: CommandDef<I, O, C, E>,
		input: Wire<NoInfer<I>>,
		...call: ContextCallArgs<NoInfer<C>>
	): Promise<Result<ReadonlyWire<Wire<O>>, CommandFailure | E>>
	execute(
		target: CommandTarget,
		input: unknown,
		call?: HostCommandCall,
	): Promise<Result<unknown, AnyTaggedError>>
	async execute(target: CommandTarget | AnyCommandDef, input: unknown, call?: HostCommandCall) {
		const definition = readCommandDefinition(target)
		if (definition)
			return this.#directory.execute(
				{ node: target.node, name: target.name },
				input,
				call,
				definition.source,
			)
		return this.#directory.execute(target as CommandTarget, input, call)
	}
}
