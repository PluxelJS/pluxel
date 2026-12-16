import { enterOwnerInvocation } from '@pluxel/core/invocation'
import {
	formatPluginDefinitionReference,
	pluginDefinitionAddressEqual,
	type Context,
	type PluginDefinitionAddress,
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
	ReadonlyWire,
	CommandSchema,
	CommandWire,
} from '../types'
import { assertCommandSegment } from '../internal/path'
import { linkAbortSignals } from '../internal/signal'
import type {
	CommandCatalogSnapshot,
	CommandDirectory,
	CommandAddress,
	CommandPublication,
	HostCommandDescriptor,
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
	isCommandSpec,
	prepareCommandSpec,
	readCommandDefinition,
	type AnyCommandDef,
	type AnyCommandSpec,
	type CommandDef,
	type CommandGroup,
	type CommandSpec,
	type CommandSpecTree,
} from './definition'

export type CommandInvocationEvent = {
	readonly definition: PluginDefinitionAddress
	readonly name: string
	readonly get: HostCommandContext['get']
} & (
	| { readonly phase: 'start' }
	| { readonly phase: 'finish'; readonly durationMs: number; readonly outcome: string }
)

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

type CommandHandlers<T> = T extends
	| CommandDef<infer I, infer O, infer C, infer E>
	| CommandSpec<infer I, infer O, infer C, infer E>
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
export class Commands {
	declare readonly ctx: Context
	readonly #directory: CommandDirectory

	/** @internal Installed by commands(). */
	constructor(
		ctx: Context,
		directory: CommandDirectory,
		private readonly observeInvocation?: (event: CommandInvocationEvent) => void,
	) {
		Object.defineProperty(this, 'ctx', { value: ctx, enumerable: true })
		this.#directory = directory
	}

	/** Bind an owned command or subtree during init. Dispose it early with Symbol.dispose. */
	register<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		definition: CommandDef<I, O, C, E>,
		execute: CommandHandler<NoInfer<I>, NoInfer<O>, NoInfer<C>, NoInfer<E>>,
	): Disposable
	register<G extends CommandGroup>(
		definitions: G,
		handlers: CommandHandlers<NoInfer<G>>,
	): Disposable
	/** Bind a reusable spec tree under the current Plugin definition. The dotted prefix is optional. */
	register<T extends CommandSpecTree>(
		specs: T,
		handlers: CommandHandlers<NoInfer<T>>,
		options?: { readonly prefix?: string },
	): Disposable
	register(
		tree: AnyCommandDef | CommandGroup | CommandSpecTree,
		binding: unknown,
		options?: { readonly prefix?: string },
	): Disposable {
		const owner = this.ctx
		const info = owner.pluginInfo
		if (!info || !isPluginInitializing(owner))
			throw new CommandConfigError({ message: 'Register commands during Plugin or Part init()' })
		const { definitionAddress: definition, nodeAddress } = info
		if (nodeAddress.variant !== 'default')
			throw new CommandConfigError({
				message: 'Commands can only be registered by a default Plugin node',
				details: { definition: formatPluginDefinitionReference(definition) },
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
				const member = ownedGroup && readCommandDefinition(value)
				if (member) {
					registered.push(this.#bindOwned(member, handler, definition))
				} else if (!ownedGroup && isCommandSpec(value)) {
					const name = next.join('.')
					registered.push(
						this.#bind(value, name, handler, definition, () => prepareCommandSpec(name, value)),
					)
				} else {
					if (
						ownedGroup
							? !isCommandGroup(value)
							: isCommandGroup(value) || readCommandDefinition(value)
					)
						throw new CommandConfigError({
							message: 'Expected a command definition or spec at ' + next.join('.'),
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
			if ((root || ownedGroup) && options !== undefined)
				throw new CommandConfigError({
					message: 'Only reusable command specs accept a registration prefix',
				})
			if (root) {
				registered.push(this.#bindOwned(root, binding, definition))
			} else {
				if (
					options !== undefined &&
					dataEntries(options, 'command registration options').some(([key]) => key !== 'prefix')
				)
					throw new CommandConfigError({
						message: 'Expected command registration options with an optional prefix',
					})
				const { prefix } = options ?? {}
				if (prefix !== undefined && typeof prefix !== 'string')
					throw new CommandConfigError({ message: 'Expected a dotted command prefix' })
				const path = prefix === undefined ? [] : prefix.split('.')
				for (const segment of path) assertCommandSegment(segment)
				bindTree(tree, binding, path)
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
		prepare: () => ReturnType<typeof prepareCommandSpec>,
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
		const owner = this.ctx
		const descriptor = Object.freeze({ ...plan.descriptor, definition })
		const lifetime = ownerInvocationLifetime(owner)
		const observe = this.observeInvocation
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
					const facts = { definition, name: descriptor.name, get: contextGetter(values) }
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
			spec,
			execute: invoke,
		})
		return registration.dispose
	}

	snapshot(): CommandCatalogSnapshot {
		return this.#directory.snapshot()
	}
	subscribe(listener: (revision: number) => void | Promise<void>): () => void {
		return this.#directory.subscribe(listener)
	}
	/** Resolve the current registration. Deferred calls must not follow a replacement. */
	capture<
		I extends CommandObjectSchema,
		O extends CommandSchema,
		C extends ContextSpec,
		E extends AnyTaggedError,
	>(
		target: CommandDef<I, O, C, E>,
	): Result<StaticCommandPublication<I, O, C, E>, CommandNotFoundError | PublicationGoneError>
	capture(target: CommandAddress): Result<CommandPublication, CommandNotFoundError>
	capture(
		target: CommandAddress | AnyCommandDef,
	): Result<CommandPublication, CommandNotFoundError | PublicationGoneError> {
		const definition = readCommandDefinition(target)
		return definition
			? this.#directory.capture(
					{ definition: definition.definition, name: definition.name },
					definition.spec,
				)
			: this.#directory.capture(target as CommandAddress)
	}
	execute<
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
	execute(
		target: CommandAddress,
		input: unknown,
		call?: HostCommandCallOptions,
	): Promise<Result<unknown, AnyTaggedError>>
	async execute(
		target: CommandAddress | AnyCommandDef,
		input: unknown,
		call?: HostCommandCallOptions,
	) {
		const definition = readCommandDefinition(target)
		return definition
			? this.#executeDefinition(definition, input, call)
			: this.#directory.execute(target as CommandAddress, input, call)
	}

	#executeDefinition(
		{ definition, name, spec }: DefinitionMetadata,
		input: unknown,
		call: HostCommandCallOptions | undefined,
	) {
		return this.#directory.execute({ definition, name }, input, call, spec)
	}
}
