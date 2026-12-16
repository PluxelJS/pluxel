import type { ArgvBinding } from './argv/types'
import type { AnyTaggedError, Result as BetterResult } from 'better-result'
import type { Static, StaticDecode, TObject, TRecord, TSchema, TString } from '@sinclair/typebox'
import type { CommandErrorClass, CommandFailure } from './failures'

export type CommandSchema = TSchema
/** Value seen by validators and the command implementation after local codecs run. */
export type CommandInfer<S extends CommandSchema> = StaticDecode<S>
/** JSON value accepted and returned by public command boundaries. */
export type CommandWire<S extends CommandSchema> = Static<S>
/** Direct object schemas and self-contained references to an object schema. */
export type CommandObjectSchema =
	| TObject
	| TRecord<TString, TSchema>
	| (TSchema & { readonly $ref: string })

export type CommandValidationIssue = {
	/** Path segments from the command root to the invalid value. Omitted for command-wide issues. */
	path?: Array<string | number>
	message: string
	/** Stable author-defined code when callers need to branch without parsing `message`. */
	code?: string
	/** Optional diagnostic facts. Carriers decide whether they are safe to expose. */
	meta?: Record<string, unknown>
}

export function issue(
	message: string,
	options?: {
		path?: Array<string | number>
		code?: string
		meta?: Record<string, unknown>
	},
): CommandValidationIssue {
	return {
		message,
		...(options?.path ? { path: options.path } : {}),
		...(options?.code ? { code: options.code } : {}),
		...(options?.meta ? { meta: options.meta } : {}),
	}
}

/**
 * Per-invocation data record passed through command carriers.
 *
 * Context extensions should use enumerable own data properties; carrier runtimes may copy the
 * record to replace `signal` with a host-composed signal before execution.
 */
export interface CommandContext {
	readonly signal?: AbortSignal
}

export type CommandContextArgs<Ctx extends CommandContext> = CommandContext extends Ctx
	? [context?: Ctx]
	: [context: Ctx]

export type CommandJsonValue =
	| null
	| string
	| number
	| boolean
	| readonly CommandJsonValue[]
	| {
			readonly [key: string]: CommandJsonValue
	  }

/** Descriptive hints for callers. Authorization and idempotency remain application contracts. */
export type CommandAnnotations = {
	readonly readOnly?: boolean
	readonly destructive?: boolean
	readonly idempotent?: boolean
	readonly deprecated?: boolean
	readonly title?: string
	readonly tags?: readonly string[]
}

export type CommandDescriptor = {
	readonly name: string
	readonly description: string
	readonly inputSchema: Readonly<Record<string, unknown>>
	readonly cli?: ArgvBinding<any>
	readonly annotations?: CommandAnnotations
}

export type PublishedCommandDescriptor = CommandDescriptor & {
	readonly outputSchema: Readonly<Record<string, unknown>>
	/** Canonical names of the trusted contexts required by the server. */
	readonly requiredContexts?: readonly string[]
	/** Canonical snake_case tags of declared domain failures. */
	readonly errorReasons?: readonly string[]
}

export type ReadonlyWire<T> = T extends readonly (infer Item)[]
	? number extends T['length']
		? readonly ReadonlyWire<Item>[]
		: { readonly [K in keyof T]: ReadonlyWire<T[K]> }
	: T extends object
		? { readonly [K in keyof T]: ReadonlyWire<T[K]> }
		: T

export type PublishedCommandConfig<
	SIn extends CommandObjectSchema,
	SOut extends CommandSchema,
	Ctx extends CommandContext = CommandContext,
	E extends AnyTaggedError = never,
> = DefineCommandConfig<SIn, ReadonlyWire<CommandWire<NoInfer<SOut>>>, Ctx, NoInfer<E>> & {
	readonly output: SOut
	readonly requiredContexts?: readonly string[]
	readonly errors?: readonly CommandErrorClass<E>[]
}

export type DefineCommandConfig<
	SIn extends CommandObjectSchema,
	O,
	Ctx extends CommandContext = CommandContext,
	E extends AnyTaggedError = never,
> = {
	readonly name: string
	readonly description: string
	readonly input: SIn
	readonly cli?: ArgvBinding<CommandWire<NoInfer<SIn>>>
	readonly annotations?: CommandAnnotations
	readonly execute: (
		input: CommandInfer<SIn>,
		context: Ctx,
	) => BetterResult<O, CommandFailure | E> | Promise<BetterResult<O, CommandFailure | E>>
}

declare const commandInputType: unique symbol

export interface Command<
	I = unknown,
	O = unknown,
	Ctx extends CommandContext = CommandContext,
	E extends AnyTaggedError = never,
> {
	readonly name: string
	readonly descriptor: CommandDescriptor
	/** @internal Keeps input invariant for argv bindings. */
	readonly [commandInputType]?: (input: I) => I
	readonly execute: (
		candidate: I,
		...context: CommandContextArgs<Ctx>
	) => Promise<BetterResult<O, CommandFailure | E>>
}

export type AnyCommand<Ctx extends CommandContext = CommandContext> = Command<any, unknown, Ctx>
