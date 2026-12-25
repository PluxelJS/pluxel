import { Result, type AnyTaggedError, type Result as BetterResult } from 'better-result'
import { compileCommand, compileCommandSchema } from './compile'
import { deepFreeze } from './internal/freeze'
import { jsonValueIssue, type CompiledSchema, type JsonValidator } from './schema'
import { cloneJsonValue, markStrictJsonSnapshot } from './internal/json'
import { normalizeRequiredContexts } from './internal/required-contexts'
import { isCommandFailureData, isCommandResult } from './internal/result'
import { abortSignalFailure, isSignalAborted, isSignalError } from './internal/signal'
import {
	captureDomainErrors,
	CommandConfigError,
	InputValidationError,
	InternalCommandError,
	OutputEncodingError,
	type CommandErrorClass,
	type CommandFailure,
} from './failures'
import {
	type Command,
	type CommandContext,
	type CommandContextArgs,
	type CommandDescriptor,
	type CommandPresentation,
	type CommandSchema,
	type PublishedCommandAnnotations,
	type PublishedCommandConfig,
	type DefineCommandConfig,
	type CommandInfer,
	type CommandJsonValue,
	type CommandObjectSchema,
	type CommandValidationIssue,
	type CommandWire,
	type PublishedCommandDescriptor,
} from './types'

function inputFailure(
	issues: readonly CommandValidationIssue[],
	cause?: unknown,
): InputValidationError {
	return new InputValidationError({
		message: 'Invalid command input',
		issues: issues.map(({ path, code, message }) => ({
			...(path ? { path } : {}),
			...(code ? { code } : {}),
			message,
		})),
		cause,
	})
}

function cancellation(context: CommandContext): CommandFailure | undefined {
	if (context.signal && isSignalAborted(context.signal)) return abortSignalFailure(context.signal)
	return undefined
}

/** Detach queued wire data without applying schema defaults or invoking user codecs. */
export function snapshotCommandInput(
	candidate: unknown,
): BetterResult<CommandJsonValue, InputValidationError> {
	try {
		return Result.ok(deepFreeze(cloneJsonValue(candidate) as CommandJsonValue))
	} catch (cause) {
		return Result.err(inputFailure([jsonValueIssue(cause)], cause))
	}
}

function decodeInput<S extends CommandObjectSchema>(
	input: CompiledSchema<S>,
	candidate: unknown,
): BetterResult<CommandInfer<S>, InputValidationError> {
	const validated = input.validateInput(candidate)
	if (validated.ok !== true) return Result.err(inputFailure(validated.issues))
	try {
		return Result.ok(input.decode(validated.value))
	} catch (error) {
		return Result.err(
			inputFailure(
				[
					{
						message: 'Input could not be decoded',
						code: 'codec_decode',
					},
				],
				error,
			),
		)
	}
}

/** Compile a local input boundary for carriers that own their execution lifetime. */
export function compileCommandInput<S extends CommandObjectSchema>(
	config: Omit<DefineCommandConfig<S, unknown>, 'execute'>,
): {
	readonly descriptor: CommandDescriptor
	readonly decode: (candidate: unknown) => BetterResult<CommandInfer<S>, InputValidationError>
	readonly present: (locale?: string) => CommandPresentation
} {
	const { descriptor, input, present } = compileCommand(config)
	return Object.freeze({
		descriptor,
		decode: (candidate: unknown) => decodeInput(input, candidate),
		present,
	})
}

export function defineCommand<
	SIn extends CommandObjectSchema,
	O,
	Ctx extends CommandContext = CommandContext,
>(config: DefineCommandConfig<SIn, O, Ctx>): Command<CommandWire<SIn>, O, Ctx> {
	const { execute, ...definition } = config
	const compiled = compileCommand(definition)
	const invoke = compileExecution<SIn, O, Ctx>(compiled.descriptor.name, compiled.input)
	return executable(compiled.descriptor, invoke, execute)
}

/** Compile one wire boundary. Each invocation supplies its own implementation and call context. */
export function preparePublishedCommand<
	SIn extends CommandObjectSchema,
	SOut extends CommandSchema,
	Ctx extends CommandContext,
	E extends AnyTaggedError = never,
>(
	config: Omit<PublishedCommandConfig<SIn, SOut, Ctx, E>, 'execute'>,
): {
	descriptor: PublishedCommandDescriptor
	present: (locale?: string) => CommandPresentation
	invoke: (
		candidate: CommandWire<SIn>,
		context: Ctx,
		implementation: Handler<SIn, Ctx>,
	) => Promise<BetterResult<CommandWire<SOut>, CommandFailure | E>>
} {
	const { output, requiredContexts, errors, ...definition } = config
	if (!output)
		throw new CommandConfigError({
			message: 'Published commands require an output schema',
			details: { command: config.name, field: 'output' },
		})
	const compiled = compileCommand(definition, true)
	const plan = compileCommandSchema(output, config.name, 'output', true)
	const contexts = normalizeRequiredContexts(requiredContexts, config.name)
	const domain = captureDomainErrors(errors)
	const descriptor = markStrictJsonSnapshot(
		deepFreeze({
			...compiled.descriptor,
			annotations: compiled.descriptor.annotations as PublishedCommandAnnotations,
			outputSchema: plan.jsonSchema,
			...(contexts ? { requiredContexts: contexts } : {}),
			...(domain?.reasons && { errorReasons: domain.reasons }),
		}),
	)
	return {
		descriptor,
		present: compiled.present,
		invoke: compileExecution<SIn, CommandWire<SOut>, Ctx, E>(
			descriptor.name,
			compiled.input,
			plan.validateOutput,
			domain?.classes,
		),
	}
}

type Handler<I extends CommandObjectSchema, C extends CommandContext> = (
	input: CommandInfer<I>,
	context: C,
) => unknown

function executable<
	I extends CommandObjectSchema,
	O,
	C extends CommandContext,
	D extends CommandDescriptor,
	E extends AnyTaggedError,
>(
	descriptor: D,
	invoke: (
		candidate: CommandWire<I>,
		context: C,
		handler: Handler<I, C>,
	) => Promise<BetterResult<O, CommandFailure | E>>,
	handler: Handler<I, C>,
): Command<CommandWire<I>, O, C, E> & { readonly descriptor: D } {
	if (typeof handler !== 'function')
		throw new CommandConfigError({
			message: 'Command execute must be a function',
			details: { field: 'execute' },
		})
	return Object.freeze({
		name: descriptor.name,
		descriptor,
		execute: (input: CommandWire<I>, ...args: CommandContextArgs<C>) =>
			invoke(input, (args[0] ?? {}) as C, handler),
	})
}

function compileExecution<
	SIn extends CommandObjectSchema,
	O,
	Ctx extends CommandContext,
	E extends AnyTaggedError = never,
>(
	name: string,
	input: CompiledSchema<SIn>,
	validateOutput?: JsonValidator<O>,
	errors?: readonly CommandErrorClass<E>[],
) {
	return async (
		candidate: CommandWire<SIn>,
		context: Ctx,
		implementation: Handler<SIn, Ctx>,
	): Promise<BetterResult<O, CommandFailure | E>> => {
		try {
			const prior = cancellation(context)
			if (prior) return Result.err(prior)
			const decoded = decodeInput(input, candidate)
			if (decoded.isErr()) return decoded
			const beforeHandler = cancellation(context)
			if (beforeHandler) return Result.err(beforeHandler)
			let output: unknown
			try {
				output = await implementation(decoded.value, context)
			} catch (error) {
				if (isSignalError(context.signal, error)) {
					return Result.err(cancellation(context)!)
				}
				return Result.err(new InternalCommandError({ message: 'Command failed', cause: error }))
			}
			if (!isCommandResult(output))
				return Result.err(
					new InternalCommandError({
						message: 'Command returned an invalid Result',
						cause: output,
					}),
				)
			if (output.isErr()) {
				const { error } = output
				if (isCommandFailureData(error) || errors?.some((type) => error instanceof type))
					return output as BetterResult<O, CommandFailure | E>
				return Result.err(
					new InternalCommandError({
						message: 'Command returned an undeclared failure',
						cause: error,
					}),
				)
			}
			if (validateOutput) {
				const checked = validateOutput(output.value)
				if (checked.ok !== true)
					return Result.err(
						new OutputEncodingError({
							message: 'Command returned an invalid output',
							cause: { command: name, issues: checked.issues },
						}),
					)
				return Result.ok(checked.value)
			}
			return output as BetterResult<O, CommandFailure | E>
		} catch (error) {
			return Result.err(new InternalCommandError({ message: 'Command failed', cause: error }))
		}
	}
}
