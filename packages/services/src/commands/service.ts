import { type Context as CoreContext } from '@pluxel/core'
import {
	CommandError,
	Result,
	createCommandRegistry,
	defineCommand,
	type Command,
	type CommandCatalogSnapshot,
	type CommandContext,
	type CommandDescriptor,
	type CommandRegistration,
	type CommandFailure,
	type DefineCommandConfig,
	type ObjectSchema,
	type Wire,
} from '@pluxel/commands'
import { enterOwnerInvocation } from '@pluxel/core/internal'
import { createCommandMount, type CommandMount } from './mount'
import { pinOwnerContext } from '../internal/owner-view'
import {
	assertPermissionContext,
	isSignalAborted,
	replaceContextSignal,
	signalReason,
	throwIfSignalAborted,
} from '../permissions/context'
import { PermissionEngineError, type Perm } from '../permissions/token'

export type { CommandCatalogSnapshot } from '@pluxel/commands'
export type { CommandMount } from './mount'

type CatalogCall = CommandContext & { readonly permissionContext?: Perm.Context }

/** Trusted input for a Host business command. Construct the identity at the caller's entry point. */
export interface HostCommandCall extends CommandContext {
	readonly permissionContext: Perm.Context
}

/** Context received by a Host business handler after invocation admission and deadline setup. */
export interface HostCommandContext extends HostCommandCall {
	readonly signal: AbortSignal
}

export class CommandsService {
	private registry?: ReturnType<typeof createCommandRegistry<CatalogCall>>

	constructor(
		public readonly ctx: CoreContext,
		private readonly rootService?: CommandsService,
	) {
		pinOwnerContext(this, ctx)
	}

	/** Publish a business command until its owner stops or the returned handle is disposed. */
	register<S extends ObjectSchema, O>(
		definition: DefineCommandConfig<S, O, HostCommandContext>,
	): CommandRegistration<Wire<S>, O, HostCommandCall>
	/** Publish a compiled management command from the Host root. */
	register<I, O>(command: Command<I, O>): CommandRegistration<I, O>
	register<I, O, S extends ObjectSchema>(
		definition: Command<I, O> | DefineCommandConfig<S, O, HostCommandContext>,
	): CommandRegistration<I, O> | CommandRegistration<Wire<S>, O, HostCommandCall> {
		const root = this.ctx === this.ctx.root
		if ('descriptor' in definition) {
			if (!root) {
				throw new CommandError('COMMAND_CONFIG', 'Register the business command definition')
			}
			return this.registerFor(this.ctx, definition)
		}
		if (root) throw new CommandError('COMMAND_CONFIG', 'Register a compiled root command')
		return this.registerFor(this.ctx, defineHostCommand(definition))
	}

	/** Create an empty carrier publication mount owned by the calling Context. */
	createMount<Ctx extends CommandContext = CommandContext>(): CommandMount<Ctx> {
		return createCommandMount<Ctx>(this.ctx)
	}

	list(): readonly CommandDescriptor[] {
		return this.rootRegistry().list()
	}

	/** Return the registry's current immutable catalog snapshot. */
	snapshot(): CommandCatalogSnapshot {
		return this.rootRegistry().snapshot()
	}

	/** Subscribe to command publication changes. The caller owns the returned disposer. */
	subscribe(listener: (snapshot: CommandCatalogSnapshot) => void): () => void {
		return this.rootRegistry().subscribe(listener)
	}

	execute(
		name: string,
		candidate: unknown,
		context?: CatalogCall,
	): Promise<Result<unknown, CommandFailure>> {
		return this.rootRegistry().execute(name, candidate, context)
	}

	private rootRegistry(): ReturnType<typeof createCommandRegistry<CatalogCall>> {
		const rootService = this.rootService ?? this
		return (rootService.registry ??= createCommandRegistry())
	}

	private registerFor<I, O>(
		owner: CoreContext,
		command: Command<I, O, CatalogCall>,
	): CommandRegistration<I, O, CatalogCall> {
		const registration = this.rootRegistry().register(bindCommandOwner(owner, command))
		let active = true
		const cleanup = () => {
			if (!active) return
			active = false
			registration.dispose()
		}

		let guard: { cancel(): void }
		try {
			guard = owner.effects.defer(cleanup, { tag: `Command:${registration.name}` })
		} catch (error) {
			cleanup()
			throw error
		}

		const ownedRegistration = Object.create(registration) as CommandRegistration<I, O, CatalogCall>
		Object.defineProperty(ownedRegistration, 'dispose', {
			value() {
				guard.cancel()
				cleanup()
			},
			enumerable: true,
		})
		Object.defineProperty(ownedRegistration, Symbol.dispose, {
			value() {
				guard.cancel()
				cleanup()
			},
		})
		return Object.freeze(ownedRegistration)
	}
}

function defineHostCommand<S extends ObjectSchema, O>(
	definition: DefineCommandConfig<S, O, HostCommandContext>,
): Command<Wire<S>, O, CatalogCall> {
	const execute = definition.execute
	if (typeof execute !== 'function') {
		throw new CommandError('COMMAND_CONFIG', 'Command execute must be a function')
	}
	return defineCommand<S, O, CatalogCall>({
		...definition,
		async execute(input, context) {
			// The owner boundary already composed the identity signal into context.signal before deadline setup.
			const signal = context.signal!
			const permissionContext = replaceContextSignal(context.permissionContext!, signal)
			try {
				return await execute(input, { ...context, permissionContext, signal })
			} catch (error) {
				if (isSignalAborted(signal) && Object.is(error, signalReason(signal))) throw error
				if (error instanceof PermissionEngineError) {
					return Result.err({
						code: 'DEPENDENCY',
						message: 'Permission check unavailable',
						cause: error,
					})
				}
				throw error
			}
		},
	})
}

function bindCommandOwner<I, O>(
	owner: CoreContext,
	command: Command<I, O, CatalogCall>,
): Command<I, O, CatalogCall> {
	const business = owner !== owner.root
	return {
		name: command.name,
		descriptor: command.descriptor,
		async execute(candidate: I, context?: CatalogCall): Promise<Result<O, CommandFailure>> {
			let signal: AbortSignal | undefined
			let permissionContext: Perm.Context | undefined
			try {
				signal = context?.signal
				if (signal !== undefined) {
					if (!(signal instanceof AbortSignal)) {
						throw new TypeError('Command context signal must be an AbortSignal')
					}
					isSignalAborted(signal)
				}
				if (business) {
					permissionContext = context?.permissionContext
					assertPermissionContext(permissionContext)
					const identitySignal = permissionContext.signal
					if (identitySignal) {
						signal =
							signal && signal !== identitySignal
								? AbortSignal.any([identitySignal, signal])
								: identitySignal
					}
					if (signal && isSignalAborted(signal)) {
						// The compiled business command classifies inherited timeouts before running its handler.
						return command.execute(candidate, { signal, permissionContext })
					}
				}
			} catch (error) {
				return Result.err({ code: 'INTERNAL', message: 'Invalid command context', cause: error })
			}
			let lease
			try {
				throwIfSignalAborted(signal)
				lease = enterOwnerInvocation(owner, signal)
			} catch (error) {
				return Result.err(cancellationFailure(error))
			}
			try {
				return await command.execute(candidate, {
					...context,
					signal: lease.signal,
					...(permissionContext ? { permissionContext } : {}),
				})
			} catch (error) {
				return Result.err({ code: 'INTERNAL', message: 'Command execution failed', cause: error })
			} finally {
				lease.dispose()
			}
		},
	}
}

function cancellationFailure(error: unknown): CommandFailure {
	return { code: 'ABORTED', message: 'Command cancelled', cause: error }
}
