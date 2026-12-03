import { formatPluginNodeReference, type Context, type PluginNodeAddress } from '@pluxel/core'
import {
	enterOwnerInvocation,
	isPluginInitializing,
	ownerInvocationLifetime,
} from '@pluxel/core/internal'
import {
	CommandError,
	Result,
	type CommandFailure,
	type CommandRegistration,
	type Infer,
	type ObjectSchema,
	type Registration,
	type Schema,
	type Wire,
} from '@pluxel/commands'
import {
	assertCommandAccess,
	linkAbortSignals,
	preparePublishedCommand,
	type PublishedCommandConfig,
	type PublishedCommandDescriptor,
	type ReadonlyWire,
} from '@pluxel/commands/internal'
import type {
	CommandCatalogSnapshot,
	CommandDirectory,
	CommandTarget,
	HostCommandDescriptor,
} from './directory'
import {
	bindCaller,
	callerAuthority,
	CommandOperation,
	runOperation,
	type CommandCaller,
	type HostCommandCall,
	type HostCommandContext,
} from './operation'
import { pinOwnerContext } from '../internal/owner-view'

export type CommandInvocationEvent = {
	readonly node: PluginNodeAddress
	readonly name: string
	readonly subjectKey?: string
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
type RegistrationReceipt = Registration & {
	readonly name: string
	readonly descriptor: HostCommandDescriptor
}
type Shape<I extends ObjectSchema, O extends Schema> = PublishedCommandConfig<
	I,
	O,
	HostCommandContext
>
type Contract<I extends ObjectSchema, O extends Schema> = Omit<Shape<I, O>, 'execute'>
type OutputOf<O extends Schema> = ReadonlyWire<Wire<NoInfer<O>>>
type WithCaller<I extends ObjectSchema, O extends Schema> = Contract<I, O> & {
	readonly executeAs: (
		subjectKey: string,
		input: Infer<I>,
		run: HostCommandContext,
	) => ReturnType<Shape<I, O>['execute']>
}
type WithOperation<I extends ObjectSchema, O extends Schema, V, E> = Contract<I, O> & {
	readonly operation: CommandOperation<Infer<I>, V, E>
	readonly mapResult: (result: Result<V, E>) => Result<OutputOf<O>, CommandFailure>
}
type NativeOperation<I extends ObjectSchema, O extends Schema> = Contract<I, O> & {
	readonly operation: CommandOperation<Infer<I>, OutputOf<O>, CommandFailure>
}
const callerRequired = () =>
	Result.err({ code: 'CALLER_REQUIRED' as const, message: 'This command requires a bound caller' })
const identity = <T>(value: T) => value
const callFields = new Set<PropertyKey>(['signal', 'deadlineMs', 'meta', 'cli'])

function readCall(context: HostCommandCall): HostCommandCall {
	if (
		!context ||
		typeof context !== 'object' ||
		Array.isArray(context) ||
		Reflect.ownKeys(context).some((key) => !callFields.has(key))
	)
		throw new TypeError('Expected command invocation options (signal, deadlineMs, meta or cli)')
	const { signal, deadlineMs, meta, cli } = context
	if (signal !== undefined && !(signal instanceof AbortSignal))
		throw new TypeError('Invalid command signal')
	if (cli !== undefined) {
		const { raw, route } = cli
		const tokens = Array.isArray(raw) ? Object.freeze([...raw]) : undefined
		if (
			typeof route !== 'string' ||
			!route ||
			!(typeof raw === 'string' || tokens?.every((token) => typeof token === 'string'))
		)
			throw new TypeError('Invalid CLI invocation source')
		return {
			signal,
			deadlineMs,
			meta,
			cli: Object.freeze({ route, raw: typeof raw === 'string' ? raw : tokens! }),
		}
	}
	return { signal, deadlineMs, meta }
}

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

	[bindCaller](authority: typeof callerAuthority, currentCaller: () => CommandCaller) {
		if (authority !== callerAuthority) throw new TypeError('Expected a verified caller binding')
		return async (
			target: CommandTarget,
			input: unknown,
			run?: HostCommandCall,
		): Promise<Result<unknown, CommandFailure>> => {
			let caller: CommandCaller
			try {
				caller = currentCaller()
			} catch (cause) {
				return Result.err({ code: 'INTERNAL', message: 'Command caller is unavailable', cause })
			}
			return this.#directory.execute(target, input, run, caller)
		}
	}

	register<I extends ObjectSchema, O extends Schema>(
		definition: Shape<I, O> & { executeAs?: never; operation?: never; mapResult?: never },
	): HostCommandRegistration<Wire<I>, Wire<O>>
	register<I extends ObjectSchema, O extends Schema>(
		definition: WithCaller<I, O> & { execute?: never; operation?: never; mapResult?: never },
	): RegistrationReceipt
	register<I extends ObjectSchema, O extends Schema>(
		definition: NativeOperation<I, O> & { execute?: never; executeAs?: never; mapResult?: never },
	): RegistrationReceipt
	register<I extends ObjectSchema, O extends Schema, V, E>(
		definition: WithOperation<I, O, V, E> & { execute?: never; executeAs?: never },
	): RegistrationReceipt
	register<I extends ObjectSchema, O extends Schema, V, E>(
		config: Shape<I, O> | WithCaller<I, O> | NativeOperation<I, O> | WithOperation<I, O, V, E>,
	): RegistrationReceipt | HostCommandRegistration<Wire<I>, Wire<O>> {
		const owner = this.ctx
		if (!owner.pluginInfo || !isPluginInitializing(owner))
			throw new CommandError('COMMAND_CONFIG', 'Register commands during Plugin or Part init()')
		const definition = { ...config }
		if (
			['execute', 'executeAs', 'operation'].filter((field) => field in definition).length !== 1 ||
			('mapResult' in definition && !('operation' in definition))
		)
			throw new CommandError('COMMAND_CONFIG', 'Choose execute, executeAs or a protected operation')
		const node = owner.pluginInfo.nodeAddress
		let access: NonNullable<PublishedCommandDescriptor['access']>
		let handlerFor: (caller?: CommandCaller) => Shape<I, O>['execute']
		if ('operation' in definition) {
			if (!CommandOperation.ownedBy(definition.operation, owner))
				throw new CommandError(
					'COMMAND_CONFIG',
					'Publish a protected operation owned by this Plugin generation',
				)
			access = definition.operation.requirement
			if ('mapResult' in definition) {
				const { operation, mapResult } = definition
				if (typeof mapResult !== 'function')
					throw new CommandError('COMMAND_CONFIG', 'Expected a command result mapping')
				handlerFor = (caller) =>
					caller
						? (input, run) => operation[runOperation](input, caller, run, mapResult)
						: callerRequired
			} else {
				const { operation } = definition
				handlerFor = (caller) =>
					caller
						? (input, run) => operation[runOperation](input, caller, run, identity)
						: callerRequired
			}
		} else if ('executeAs' in definition) {
			const { executeAs } = definition
			if (typeof executeAs !== 'function')
				throw new CommandError('COMMAND_CONFIG', 'Expected a caller-aware command implementation')
			access = Object.freeze({ kind: 'caller' })
			handlerFor = (caller) =>
				caller ? (input, run) => executeAs(caller.subjectKey, input, run) : callerRequired
		} else {
			const { execute } = definition
			if (typeof execute !== 'function')
				throw new CommandError('COMMAND_CONFIG', 'Command execute must be a function')
			access = Object.freeze({ kind: 'plain' })
			handlerFor = () => execute
		}
		const {
			execute: _execute,
			executeAs: _executeAs,
			operation: _operation,
			mapResult: _mapResult,
			...contract
		} = definition as Contract<I, O> &
			Partial<Record<'execute' | 'executeAs' | 'operation' | 'mapResult', unknown>>
		const plan = compileHostCommand(node, contract, access)
		const descriptor = Object.freeze({ ...plan.descriptor, node, access })
		const lifetime = ownerInvocationLifetime(owner)
		const observe = this.observeInvocation
		const gone = () =>
			Result.err({
				code: 'PUBLICATION_GONE' as const,
				message: 'Command ' + descriptor.name + ' is no longer available',
			})
		async function invoke(
			input: Wire<I>,
			options: HostCommandCall = {},
			caller?: CommandCaller,
		): Promise<Result<Wire<O>, CommandFailure>> {
			if (lifetime.closed || !registration.published()) return gone()
			try {
				const call = readCall(options)
				if (lifetime.closed || !registration.published()) return gone()
				const lease = enterOwnerInvocation(owner)
				let linked: ReturnType<typeof linkAbortSignals> | undefined
				try {
					linked = linkAbortSignals(lease.signal, call.signal, caller?.signal)
					const run = { ...call, signal: linked.signal! }
					const handler = handlerFor(caller)
					if (!observe) return await plan.invoke(input, run, handler)
					const facts = {
						node,
						name: descriptor.name,
						...(caller && { subjectKey: caller.subjectKey }),
					}
					const start = performance.now()
					observe(Object.freeze({ ...facts, phase: 'start' }))
					let outcome: 'ok' | CommandFailure['code'] = 'INTERNAL'
					try {
						const result = await plan.invoke(input, run, handler)
						outcome = result.isOk() ? 'ok' : result.error.code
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
				return Result.err({ code: 'INTERNAL', message: 'Command invocation failed', cause })
			}
		}
		const registration = this.#directory.register(owner, {
			descriptor,
			execute: (input, run, caller) => invoke(input as Wire<I>, run, caller),
		})
		return Object.freeze({
			name: descriptor.name,
			descriptor,
			dispose: registration.dispose,
			[Symbol.dispose]: registration.dispose,
			...(access.kind === 'plain' && {
				execute: (input: Wire<I>, run?: HostCommandCall) => invoke(input, run),
			}),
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
		run?: HostCommandCall,
	): Promise<Result<unknown, CommandFailure>> {
		return this.#directory.execute(target, input, run)
	}
}

function compileHostCommand<I extends ObjectSchema, O extends Schema>(
	node: PluginNodeAddress,
	definition: Contract<I, O>,
	access: HostCommandDescriptor['access'],
) {
	try {
		const plan = preparePublishedCommand<I, O, HostCommandContext>(definition)
		assertCommandAccess(definition.name, access, plan.descriptor.inputSchema)
		return plan
	} catch (cause) {
		if (!(cause instanceof CommandError) || cause.code !== 'COMMAND_CONFIG') throw cause
		const reference = formatPluginNodeReference(node)
		const command = definition.name
		throw new CommandError('COMMAND_CONFIG', cause.publicMessage, {
			message: reference + ' / ' + command + ': ' + cause.message,
			details: { ...cause.details, node: reference, command },
			cause,
		})
	}
}
