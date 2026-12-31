import { enterOwnerInvocation } from '@pluxel/core/invocation'
import {
	formatPluginDefinitionReference,
	pluginDefinitionAddressEqual,
	type Context,
	type PluginDefinitionAddress,
	type SERVICE_ACCESS,
} from '@pluxel/core'
import { isPluginInitializing, ownerInvocationLifetime } from '@pluxel/core/internal'
import { Result, type AnyTaggedError } from 'better-result'
import {
	CommandConfigError,
	CommandNotFoundError,
	InternalCommandError,
	PublicationGoneError,
	type CommandFailure,
} from '../failures'
import type {
	CommandInfer,
	CommandObjectSchema,
	CommandPresentation,
	ReadonlyWire,
	CommandSchema,
	CommandWire,
} from '../types'
import { assertCommandSegment } from '../internal/path'
import { linkAbortSignals } from '../internal/signal'
import type {
	CommandCatalogSnapshot,
	CommandDirectory,
	CommandPublication,
	CommandTarget,
	HostCommandDescriptor,
	HostCommandSearchOptions,
	HostCommandSearchResult,
} from './directory'
import {
	contextGetter,
	executeWithContext,
	readCommandCall,
	requireContexts,
	type CommandHandlerContext,
	type ContextCallArgs,
	type ContextEntries,
	type ContextSpec,
	type HostCommandCallOptions,
	type HostCommandContext,
} from './context'
import {
	dataEntries,
	isCommandGroup,
	readCommandDefinition,
	type AnyCommandDef,
	type AnyCommandSpec,
	type CommandDef,
	type CommandGroup,
} from './definition'

type Invocation = {
	readonly definition: PluginDefinitionAddress
	readonly name: string
	readonly get: HostCommandContext['get']
}

export type CommandInvocationEvent = Invocation & {
	/** Pairs start and finish events within one commands() installation. */
	readonly invocationId: number
} & (
		| { readonly phase: 'start' }
		| { readonly phase: 'finish'; readonly durationMs: number; readonly outcome: string }
	)

export type InvocationObserver = (
	owner: Context,
	invocation: Invocation,
) => (outcome: string) => void

type CommandHandler<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	C extends ContextSpec,
	E extends AnyTaggedError,
> = (
	input: CommandInfer<I>,
	context: CommandHandlerContext<C>,
) =>
	| Result<ReadonlyWire<CommandWire<O>>, CommandFailure | E>
	| Promise<Result<ReadonlyWire<CommandWire<O>>, CommandFailure | E>>

type CommandHandlers<T> =
	T extends CommandDef<infer I, infer O, infer C, infer E>
		? CommandHandler<I, O, C, E>
		: { readonly [K in keyof T & string]: CommandHandlers<T[K]> }

/** A local typed reference to one committed registration for a static CommandDef. */
export interface StaticCommandPublication<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	C extends ContextSpec = {},
	E extends AnyTaggedError = never,
> {
	readonly descriptor: HostCommandDescriptor
	readonly current: boolean
	execute<const Entries extends ContextEntries>(
		input: CommandWire<NoInfer<I>>,
		...call: ContextCallArgs<NoInfer<C>, Entries>
	): Promise<Result<ReadonlyWire<CommandWire<O>>, CommandFailure | E>>
}

type DefinitionMetadata = NonNullable<ReturnType<typeof readCommandDefinition>>

/** Owner-bound access to the Host command catalog. */
export interface Commands {
	readonly [SERVICE_ACCESS]?: 'all'
}

/** Owner-bound access to the Host command catalog. */
export abstract class Commands {
	static readonly access = 'all' as const

	/** @internal Installed by commands(). */
	constructor() {
		if (new.target === Commands) {
			throw new TypeError('Commands cannot be constructed directly')
		}
	}

	/** Bind an owned command or subtree during init. Dispose it early with Symbol.dispose. */
	abstract register<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		definition: CommandDef<I, O, C, E>,
		execute: CommandHandler<NoInfer<I>, NoInfer<O>, NoInfer<C>, NoInfer<E>>,
	): Disposable
	abstract register<G extends CommandGroup>(
		definitions: G,
		handlers: CommandHandlers<NoInfer<G>>,
	): Disposable

	abstract snapshot(): CommandCatalogSnapshot
	abstract search(options?: HostCommandSearchOptions): HostCommandSearchResult
	abstract present(
		targets: readonly (CommandTarget | AnyCommandDef)[],
		locale?: string,
	): readonly (CommandPresentation | null)[]
	abstract subscribe(listener: (revision: number) => void | Promise<void>): () => void

	/** Resolve the current registration. Deferred calls must not follow a replacement. */
	abstract capture<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		target: CommandDef<I, O, C, E>,
	): Result<StaticCommandPublication<I, O, C, E>, CommandNotFoundError | PublicationGoneError>
	abstract capture(target: CommandTarget): Result<CommandPublication, CommandNotFoundError>

	abstract execute<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
		const Entries extends ContextEntries,
	>(
		target: CommandDef<I, O, C, E>,
		input: CommandWire<NoInfer<I>>,
		...call: ContextCallArgs<NoInfer<C>, Entries>
	): Promise<Result<ReadonlyWire<CommandWire<O>>, CommandFailure | E>>
	abstract execute(
		target: CommandTarget,
		input: unknown,
		call?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>>
}

class CommandsView extends Commands {
	readonly #owner: Context
	readonly #directory: CommandDirectory
	readonly #observeInvocation?: InvocationObserver

	constructor(owner: Context, directory: CommandDirectory, observeInvocation?: InvocationObserver) {
		super()
		this.#owner = owner
		this.#directory = directory
		this.#observeInvocation = observeInvocation
	}

	override register<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		definition: CommandDef<I, O, C, E>,
		execute: CommandHandler<NoInfer<I>, NoInfer<O>, NoInfer<C>, NoInfer<E>>,
	): Disposable
	override register<G extends CommandGroup>(
		definitions: G,
		handlers: CommandHandlers<NoInfer<G>>,
	): Disposable
	override register(
		tree: AnyCommandDef | CommandGroup,
		binding: unknown,
		...extra: unknown[]
	): Disposable {
		const owner = this.#owner
		const info = owner.pluginInfo
		if (!info || !isPluginInitializing(owner))
			throw new CommandConfigError({ message: 'Register commands during Plugin or Part init()' })
		const { definitionAddress: definition, nodeAddress } = info
		if (nodeAddress.variant !== 'default')
			throw new CommandConfigError({
				message: 'Commands can only be registered by a default Plugin node',
				details: { definition: formatPluginDefinitionReference(definition) },
			})
		if (extra.length > 0 && extra[0] !== undefined)
			throw new CommandConfigError({
				message:
					'Commands.register() only accepts owned definitions from definePluginCommands() without options',
			})

		const registered: (() => void)[] = []
		const dispose = () => {
			for (const withdraw of registered.splice(0)) withdraw()
		}
		const root = readCommandDefinition(tree)
		const ownedGroup = isCommandGroup(tree)
		const ancestors = new Set<unknown>()
		const bindTree = (branch: unknown, handlers: unknown, path: readonly string[]): void => {
			const label = path.join('.') || 'command tree'
			if (ancestors.has(branch))
				throw new CommandConfigError({ message: 'Circular command tree at ' + label })
			ancestors.add(branch)
			const entries = dataEntries(branch, label)
			const bindings = new Map(dataEntries(handlers, 'handlers for ' + label))
			for (const [key, value] of entries) {
				assertCommandSegment(key)
				const next = [...path, key]
				const handler = bindings.get(key)
				bindings.delete(key)
				const member = readCommandDefinition(value)
				if (member) {
					registered.push(this.#bindOwned(member, handler, definition))
				} else {
					if (!isCommandGroup(value))
						throw new CommandConfigError({
							message: 'Expected a command definition or group at ' + next.join('.'),
						})
					bindTree(value, handler, next)
				}
			}
			if (bindings.size > 0)
				throw new CommandConfigError({
					message:
						'Unknown command handler at ' + [...path, bindings.keys().next().value!].join('.'),
				})
			ancestors.delete(branch)
		}
		try {
			if (root) {
				registered.push(this.#bindOwned(root, binding, definition))
			} else if (ownedGroup) {
				bindTree(tree, binding, [])
			} else {
				throw new CommandConfigError({
					message: 'Expected a CommandDef or CommandGroup from definePluginCommands()',
				})
			}
		} catch (error) {
			dispose()
			throw error
		}
		return Object.freeze({ [Symbol.dispose]: dispose })
	}

	#bindOwned(metadata: DefinitionMetadata, binding: unknown, definition: PluginDefinitionAddress) {
		if (!pluginDefinitionAddressEqual(metadata.definition, definition))
			throw new CommandConfigError({
				message: 'Register commands on their owning Plugin definition',
				details: {
					definition: formatPluginDefinitionReference(definition),
					command: metadata.name,
				},
			})
		return this.#bind(metadata.spec, metadata.name, binding, definition, metadata.plan)
	}

	#bind(
		spec: AnyCommandSpec,
		name: string,
		binding: unknown,
		definition: PluginDefinitionAddress,
		prepare: DefinitionMetadata['plan'],
	) {
		if (typeof binding !== 'function')
			throw new CommandConfigError({
				message: 'Expected a handler for command ' + name,
				details: { command: name, field: 'execute' },
			})

		let plan: ReturnType<typeof prepare>
		try {
			plan = prepare()
		} catch (cause) {
			if (!CommandConfigError.is(cause)) throw cause
			const reference = formatPluginDefinitionReference(definition)
			throw new CommandConfigError({
				message: reference + ' / ' + name + ': ' + cause.message,
				details: { ...cause.details, definition: reference, command: name },
				cause,
			})
		}
		const execute = binding as (input: unknown, context: HostCommandContext) => unknown
		const owner = this.#owner
		const descriptor = Object.freeze({ ...plan.descriptor, definition })
		const lifetime = ownerInvocationLifetime(owner)
		const observe = this.#observeInvocation
		const gone = () =>
			Result.err(
				new PublicationGoneError({
					message: `Command ${descriptor.name} is no longer available`,
				}),
			)
		async function invoke(input: unknown, options: HostCommandCallOptions = {}) {
			if (lifetime.closed || !registration.published()) return gone()
			try {
				const { signal, cli, values } = readCommandCall(options)
				if (lifetime.closed || !registration.published()) return gone()
				const lease = enterOwnerInvocation(owner)
				let linked: ReturnType<typeof linkAbortSignals> | undefined
				try {
					const signals = [lease.signal, signal]
					for (const entry of values) {
						if (entry.options.signal) signals.push(entry.options.signal(entry.value))
					}
					linked = linkAbortSignals(...signals)
					const run = { signal: linked.signal!, cli }
					const dispatch = () =>
						requireContexts(plan.fields, values) ??
						plan.invoke(input, run, (decoded, execution) =>
							executeWithContext(plan.fields, values, execution, (ctx) => execute(decoded, ctx)),
						)
					if (!observe) return await dispatch()
					const finish = observe(owner, {
						definition,
						name: descriptor.name,
						get: contextGetter(values),
					})
					let outcome = 'InternalCommandError'
					try {
						const result = await dispatch()
						outcome = result.isOk() ? 'ok' : result.error._tag
						return result
					} finally {
						finish(outcome)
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
			spec,
			present: plan.present,
			hasDynamicText: typeof spec.description === 'function' || typeof spec.title === 'function',
			execute: invoke,
		})
		return registration.dispose
	}

	override snapshot(): CommandCatalogSnapshot {
		return this.#directory.snapshot()
	}
	override search(options?: HostCommandSearchOptions): HostCommandSearchResult {
		return this.#directory.search(options)
	}
	override present(
		targets: readonly (CommandTarget | AnyCommandDef)[],
		locale?: string,
	): readonly (CommandPresentation | null)[] {
		return this.#directory.present(targets, locale)
	}
	override subscribe(listener: (revision: number) => void | Promise<void>): () => void {
		return this.#directory.subscribe(listener)
	}
	override capture<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		target: CommandDef<I, O, C, E>,
	): Result<StaticCommandPublication<I, O, C, E>, CommandNotFoundError | PublicationGoneError>
	override capture(target: CommandTarget): Result<CommandPublication, CommandNotFoundError>
	override capture(
		target: CommandTarget | AnyCommandDef,
	): Result<CommandPublication, CommandNotFoundError | PublicationGoneError> {
		return this.#directory.capture(target)
	}
	override execute<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
		const Entries extends ContextEntries,
	>(
		target: CommandDef<I, O, C, E>,
		input: CommandWire<NoInfer<I>>,
		...call: ContextCallArgs<NoInfer<C>, Entries>
	): Promise<Result<ReadonlyWire<CommandWire<O>>, CommandFailure | E>>
	override execute(
		target: CommandTarget,
		input: unknown,
		call?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>>
	override execute(
		target: CommandTarget | AnyCommandDef,
		input: unknown,
		call?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>> {
		return this.#directory.execute(target, input, call)
	}
}

/** @internal Installed by commands(). */
export function createCommandsView(
	owner: Context,
	directory: CommandDirectory,
	observeInvocation?: InvocationObserver,
): Commands {
	return new CommandsView(owner, directory, observeInvocation)
}
