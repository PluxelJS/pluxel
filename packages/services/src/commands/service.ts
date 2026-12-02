import { formatPluginNodeReference, type Context, type PluginNodeAddress } from '@pluxel/core'
import {
	enterOwnerInvocation,
	isPluginInitializing,
	ownerInvocationLifetime,
} from '@pluxel/core/internal'
import {
	CommandError,
	Result,
	type CommandContext,
	type CommandRegistration,
	type CommandFailure,
	type ObjectSchema,
	type Schema,
	type Wire,
} from '@pluxel/commands'
import {
	definePublishedCommand,
	isSignalError,
	linkAbortSignals,
	type PublishedCommandConfig,
} from '@pluxel/commands/internal'
import type {
	CommandDirectory,
	CommandTarget,
	CommandCatalogSnapshot,
	HostCommandDescriptor,
} from './directory'
import { pinOwnerContext } from '../internal/owner-view'
import { assertPermissionContext, replaceContextSignal } from '../permissions/context'
import { PermissionEngineError, type Perm } from '../permissions/token'

/** Trusted input supplied by an authenticated session, event or job. */
export interface HostCommandCall extends CommandContext {
	readonly permissionContext: Perm.Context
}

/** Admission merges the request, permission, deadline and generation cancellation. */
export interface HostCommandContext extends HostCommandCall {
	readonly signal: AbortSignal
}

export type CommandInvocationEvent = {
	readonly node: PluginNodeAddress
	readonly name: string
	readonly subjectKey: string
} & (
	| { readonly phase: 'start' }
	| {
			readonly phase: 'finish'
			readonly durationMs: number
			readonly outcome: 'ok' | CommandFailure['code']
	  }
)

export type HostCommandRegistration<Input, Output> = CommandRegistration<
	Input,
	Output,
	HostCommandCall
> & { readonly descriptor: HostCommandDescriptor }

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

	register<I extends ObjectSchema, O extends Schema>(
		definition: PublishedCommandConfig<I, O, HostCommandContext>,
	): HostCommandRegistration<Wire<I>, Wire<O>> {
		const owner = this.ctx
		if (!owner.pluginInfo || !isPluginInitializing(owner))
			throw new CommandError('COMMAND_CONFIG', 'Register commands during Plugin or Part init()')
		const node = owner.pluginInfo.nodeAddress
		const command = compileHostCommand(node, definition)
		const descriptor = Object.freeze({ ...command.descriptor, node })
		const lifetime = ownerInvocationLifetime(owner)
		const observeInvocation = this.observeInvocation
		const gone = () =>
			Result.err({
				code: 'PUBLICATION_GONE' as const,
				message: `Command ${command.name} is no longer available`,
			})
		async function execute(
			input: Wire<I>,
			context: HostCommandCall,
		): Promise<Result<Wire<O>, CommandFailure>> {
			if (lifetime.closed || !registration.published()) return gone()
			let lease
			let linked: ReturnType<typeof linkAbortSignals> | undefined
			try {
				const { signal: callerSignal, permissionContext, ...rest } = context
				const call = { ...rest, permissionContext }
				assertPermissionContext(permissionContext)
				// Reading an application context can run accessors and withdraw this registration.
				if (lifetime.closed || !registration.published()) return gone()
				if (callerSignal !== undefined && !(callerSignal instanceof AbortSignal))
					throw new TypeError('Invalid command signal')
				const identitySignal = permissionContext.signal
				lease = enterOwnerInvocation(owner)
				if (callerSignal || identitySignal)
					linked = linkAbortSignals(callerSignal, identitySignal, lease.signal)
				const invoked = { ...call, signal: linked?.signal ?? lease.signal }
				if (!observeInvocation) return await command.execute(input, invoked)
				const facts = { node, name: command.name, subjectKey: permissionContext.subjectKey }
				const start = performance.now()
				observeInvocation(Object.freeze({ ...facts, phase: 'start' as const }))
				let outcome: 'ok' | CommandFailure['code'] = 'INTERNAL'
				try {
					const result = await command.execute(input, invoked)
					outcome = result.isOk() ? 'ok' : result.error.code
					return result
				} finally {
					observeInvocation(
						Object.freeze({
							...facts,
							phase: 'finish' as const,
							durationMs: performance.now() - start,
							outcome,
						}),
					)
				}
			} catch (cause) {
				return Result.err({ code: 'INTERNAL', message: 'Command invocation failed', cause })
			} finally {
				linked?.dispose()
				lease?.dispose()
			}
		}
		const registration = this.#directory.register(owner, {
			descriptor,
			execute: (candidate, context) => execute(candidate as Wire<I>, context),
		})
		return Object.freeze({
			name: command.name,
			descriptor,
			execute,
			dispose: registration.dispose,
			[Symbol.dispose]: registration.dispose,
		})
	}

	snapshot(): CommandCatalogSnapshot {
		return this.#directory.snapshot()
	}

	subscribe(listener: (revision: number) => void | Promise<void>): () => void {
		return this.#directory.subscribe(listener)
	}

	execute(
		target: CommandTarget,
		input: unknown,
		context: HostCommandCall,
	): Promise<Result<unknown, CommandFailure>> {
		return this.#directory.execute(target, input, context)
	}
}

function compileHostCommand<I extends ObjectSchema, O extends Schema>(
	node: PluginNodeAddress,
	definition: PublishedCommandConfig<I, O, HostCommandContext>,
) {
	try {
		const handler = definition.execute
		if (typeof handler !== 'function')
			throw new CommandError('COMMAND_CONFIG', 'Command execute must be a function', {
				details: { field: 'execute' },
			})
		return definePublishedCommand<I, O, HostCommandContext>({
			...definition,
			async execute(input, context) {
				const permissionContext = replaceContextSignal(context.permissionContext, context.signal)
				try {
					return await handler(input, { ...context, permissionContext })
				} catch (cause) {
					if (isSignalError(context.signal, cause)) throw cause
					if (cause instanceof PermissionEngineError) {
						return Result.err({
							code: 'DEPENDENCY',
							message: 'Permission check unavailable',
							cause,
						})
					}
					throw cause
				}
			},
		})
	} catch (cause) {
		if (!(cause instanceof CommandError) || cause.code !== 'COMMAND_CONFIG') throw cause
		const reference = formatPluginNodeReference(node)
		const command = definition.name
		throw new CommandError('COMMAND_CONFIG', cause.publicMessage, {
			message: `${reference} / ${command}: ${cause.message}`,
			details: { ...cause.details, node: reference, command },
			cause,
		})
	}
}
