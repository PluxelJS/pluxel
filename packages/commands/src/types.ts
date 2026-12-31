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

export type Text = string | ((locale?: string) => string)

export type CommandPresentation = {
	readonly title?: string
	readonly description: string
}

export type CommandEffect = 'read' | 'write' | 'destructive'

type EffectAnnotations<Required extends boolean> =
	| { readonly effect: 'read'; readonly idempotent?: never }
	| { readonly effect: 'write' | 'destructive'; readonly idempotent?: boolean }
	| (Required extends true ? never : { readonly effect?: undefined; readonly idempotent?: boolean })

/** Descriptive hints for callers. Authorization and idempotency remain application contracts. */
export type CommandAnnotations<RequiredEffect extends boolean = false> = {
	readonly deprecated?: boolean
} & EffectAnnotations<RequiredEffect>

export type PublishedCommandAnnotations = CommandAnnotations<true>

export type CommandDescriptor = {
	readonly name: string
	readonly title?: string
	readonly description: string
	readonly keywords?: readonly string[]
	readonly inputSchema: Readonly<Record<string, unknown>>
	readonly cli?: ArgvBinding<any>
	readonly annotations?: CommandAnnotations
}

export type PublishedCommandDescriptor = Omit<CommandDescriptor, 'annotations'> & {
	readonly outputSchema: Readonly<Record<string, unknown>>
	readonly annotations: PublishedCommandAnnotations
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
> = Omit<
	DefineCommandConfig<SIn, ReadonlyWire<CommandWire<NoInfer<SOut>>>, Ctx, NoInfer<E>>,
	'annotations'
> & {
	readonly output: SOut
	readonly annotations: PublishedCommandAnnotations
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
	readonly title?: Text
	readonly description: Text
	readonly keywords?: readonly string[]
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
