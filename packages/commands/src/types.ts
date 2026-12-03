import type { ArgvBinding } from './argv/types'
import type { Result as BetterResult } from 'better-result'
import type { Static, StaticDecode, TObject, TSchema } from '@sinclair/typebox'

export type Schema = TSchema
/** Value seen by validators and the command implementation after local codecs run. */
export type Infer<S extends Schema> = StaticDecode<S>
/** JSON value accepted and returned by public command boundaries. */
export type Wire<S extends Schema> = Static<S>
/** Direct object schemas and self-contained references to an object schema. */
export type ObjectSchema = TObject | (TSchema & { readonly $ref: string })

export type ValidationIssue = {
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
): ValidationIssue {
	return {
		message,
		...(options?.path ? { path: options.path } : {}),
		...(options?.code ? { code: options.code } : {}),
		...(options?.meta ? { meta: options.meta } : {}),
	}
}

export type CommandErrorCode = 'COMMAND_CONFIG' | 'ARGUMENT_SYNTAX'

export type CommandErrorKind = 'expected' | 'fault'

export type ArgumentSyntaxReason =
	| 'input_too_long'
	| 'dangling_escape'
	| 'unterminated_quote'
	| 'duplicate_parameter'
	| 'missing_value'
	| 'unexpected_positional'
	| 'unknown_parameter'
	| 'invalid_number'
	| 'invalid_integer'
	| 'invalid_boolean'
	| 'invalid_choice'
	| 'invalid_json'

type CommandErrorDetailsByCode = {
	COMMAND_CONFIG?: {
		/** Canonical source node reference for a Host publication. */
		node?: string
		command?: string
		field?: string
		reason?: string
		/** Schema location for configuration failures that apply below a top-level field. */
		path?: Array<string | number>
	}
	ARGUMENT_SYNTAX?: {
		reason?: ArgumentSyntaxReason
		parameter?: string
		at?: { start?: number; end?: number; raw?: string }
		/** Canonical argv spellings that are close to the rejected input. */
		suggestions?: readonly string[]
		/** Closed string values accepted by the parameter. */
		allowedValues?: readonly string[]
	}
}

export type CommandErrorDetails<C extends CommandErrorCode = CommandErrorCode> =
	C extends keyof CommandErrorDetailsByCode
		? NonNullable<CommandErrorDetailsByCode[C]> | undefined
		: Record<string, unknown> | undefined

export class CommandError<C extends CommandErrorCode = CommandErrorCode> extends Error {
	readonly code: C
	readonly kind: CommandErrorKind
	readonly publicMessage: string
	readonly details?: CommandErrorDetails<C>

	constructor(
		code: C,
		publicMessage: string,
		options?: {
			message?: string
			details?: CommandErrorDetails<C>
			cause?: unknown
		},
	) {
		super(
			options?.message ?? publicMessage,
			options?.cause !== undefined ? { cause: options.cause } : undefined,
		)
		this.name = 'CommandError'
		this.code = code
		this.kind = code === 'COMMAND_CONFIG' ? 'fault' : 'expected'
		this.publicMessage = publicMessage
		this.details = options?.details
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
	/** Absolute Unix timestamp. */
	readonly deadlineMs?: number
	readonly meta?: Readonly<Record<string, unknown>>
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

export type CommandFailure = {
	readonly message: string
	readonly cause?: unknown
} & (
	| {
			readonly code: 'INPUT_VALIDATION'
			readonly issues: readonly {
				readonly path?: readonly (string | number)[]
				readonly code?: string
				readonly message: string
			}[]
	  }
	| { readonly code: 'REJECTED'; readonly reason: string; readonly details?: CommandJsonValue }
	| { readonly code: 'FORBIDDEN' | 'TIMEOUT' | 'DEPENDENCY'; readonly retryable?: boolean }
	| { readonly code: 'PUBLICATION_GONE'; readonly expectedDigest?: string }
	| {
			readonly code:
				| 'COMMAND_NOT_FOUND'
				| 'CALLER_REQUIRED'
				| 'ABORTED'
				| 'INTERNAL'
				| 'OUTPUT_ENCODING'
	  }
)

export type CommandDescriptor = {
	readonly name: string
	readonly description: string
	readonly inputSchema: Readonly<Record<string, unknown>>
	readonly cli?: ArgvBinding<any>
	readonly annotations?: CommandAnnotations
}

export type PublishedCommandDescriptor = CommandDescriptor & {
	readonly access?:
		| { readonly kind: 'plain' }
		| { readonly kind: 'caller' }
		| {
				readonly kind: 'permission'
				readonly definition: string
				readonly action: string
				readonly scope?: { readonly key: string; readonly fromInput: string }
		  }
	readonly outputSchema: Readonly<Record<string, unknown>>
	readonly rejectionDetailsSchema?: Readonly<Record<string, unknown>>
}

export type ReadonlyWire<T> = T extends readonly (infer Item)[]
	? number extends T['length']
		? readonly ReadonlyWire<Item>[]
		: { readonly [K in keyof T]: ReadonlyWire<T[K]> }
	: T extends object
		? { readonly [K in keyof T]: ReadonlyWire<T[K]> }
		: T

export type PublishedCommandConfig<
	SIn extends ObjectSchema,
	SOut extends Schema,
	Ctx extends CommandContext = CommandContext,
> = DefineCommandConfig<SIn, ReadonlyWire<Wire<NoInfer<SOut>>>, Ctx> & {
	readonly output: SOut
	/** Wire schema for optional public REJECTED details. */
	readonly rejectionDetails?: Schema
}

export type DefineCommandConfig<
	SIn extends ObjectSchema,
	O,
	Ctx extends CommandContext = CommandContext,
> = {
	readonly name: string
	readonly description: string
	readonly input: SIn
	readonly cli?: ArgvBinding<Wire<NoInfer<SIn>>>
	readonly annotations?: CommandAnnotations
	readonly execute: (
		input: Infer<SIn>,
		context: Ctx,
	) => BetterResult<O, CommandFailure> | Promise<BetterResult<O, CommandFailure>>
}

declare const commandInputType: unique symbol

export interface Command<I = unknown, O = unknown, Ctx extends CommandContext = CommandContext> {
	readonly name: string
	readonly descriptor: CommandDescriptor
	/** @internal Keeps input invariant for argv bindings. */
	readonly [commandInputType]?: (input: I) => I
	readonly execute: (
		candidate: I,
		...context: CommandContextArgs<Ctx>
	) => Promise<BetterResult<O, CommandFailure>>
}

export type AnyCommand<Ctx extends CommandContext = CommandContext> = Command<any, unknown, Ctx>
export type Registration = {
	readonly name: string
	readonly dispose: () => void
	readonly [Symbol.dispose]: () => void
}
export type CommandRegistration<
	I = unknown,
	O = unknown,
	Ctx extends CommandContext = CommandContext,
> = Command<I, O, Ctx> & Registration
