import { Result, type AnyTaggedError, type Result as BetterResult } from 'better-result'
import { compileCommand, compileCommandSchema } from './compile'
import { deepFreeze } from './internal/freeze'
import { jsonValueIssue, type CompiledSchema, type JsonValidator } from './schema'
import { cloneJsonValue } from './internal/json'
import { normalizeRequiredContexts } from './internal/required-contexts'
import { isCommandFailureData, isCommandResult } from './internal/result'
import { abortSignalFailure, isSignalAborted, isSignalError, signalReason } from './internal/signal'
import {
	CommandConfigError,
	InputValidationError,
	InternalCommandError,
	OutputEncodingError,
	TimeoutError,
	type CommandErrorClass,
	type CommandFailure,
} from './failures'
import {
	type Command,
	type CommandContext,
	type CommandContextArgs,
	type CommandDescriptor,
	type CommandSchema,
	type PublishedCommandConfig,
	type DefineCommandConfig,
	type CommandInfer,
	type CommandJsonValue,
	type CommandObjectSchema,
	type CommandValidationIssue,
	type CommandWire,
	type PublishedCommandDescriptor,
} from './types'

const maxTimerDelayMs = 2_147_483_647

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
	if (context.deadlineMs !== undefined && Date.now() >= context.deadlineMs) {
		return new TimeoutError({ message: 'Command timed out' })
	}
	return undefined
}

function invocationContext<Ctx extends CommandContext>(
	context: Ctx,
): {
	context: Ctx
	cleanup: () => void
	error?: CommandFailure
} {
	if (context.deadlineMs !== undefined && !Number.isFinite(context.deadlineMs)) {
		return {
			context,
			cleanup: () => {},
			error: new InternalCommandError({ message: 'Invalid command context deadline' }),
		}
	}
	const existing = cancellation(context)
	if (existing) return { context, cleanup: () => {}, error: existing }
	if (context.deadlineMs === undefined) return { context, cleanup: () => {} }
	const { signal, deadlineMs, ...rest } = context
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const abortCaller = () => controller.abort(signalReason(signal!))
	if (signal)
		EventTarget.prototype.addEventListener.call(signal, 'abort', abortCaller, { once: true })
	if (signal && isSignalAborted(signal)) abortCaller()
	const scheduleDeadline = () => {
		if (controller.signal.aborted) return
		const remainingMs = deadlineMs - Date.now()
		if (remainingMs <= 0) {
			controller.abort(new DOMException('Command deadline reached', 'TimeoutError'))
			return
		}
		timer = setTimeout(scheduleDeadline, Math.min(remainingMs, maxTimerDelayMs))
	}
	scheduleDeadline()
	const composed = { ...rest, deadlineMs, signal: controller.signal } as Ctx
	return {
		context: composed,
		cleanup: () => {
			if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', abortCaller)
			if (timer) clearTimeout(timer)
		},
	}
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
} {
	const { descriptor, input } = compileCommand(config)
	return Object.freeze({
		descriptor,
		decode: (candidate: unknown) => decodeInput(input, candidate),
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
	const descriptor = deepFreeze({
		...compiled.descriptor,
		outputSchema: plan.jsonSchema,
		...(contexts ? { requiredContexts: contexts } : {}),
	})
	return {
		descriptor,
		invoke: compileExecution<SIn, CommandWire<SOut>, Ctx, E>(
			descriptor.name,
			compiled.input,
			plan.validateOutput,
			errors && [...errors],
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
		let call: ReturnType<typeof invocationContext<Ctx>>
		try {
			call = invocationContext(context)
		} catch (error) {
			return Result.err(
				new InternalCommandError({ message: 'Invalid command context', cause: error }),
			)
		}
		if (call.error) return Result.err(call.error)
		try {
			const prior = cancellation(call.context)
			if (prior) return Result.err(prior)
			const decoded = decodeInput(input, candidate)
			if (decoded.isErr()) return decoded
			const beforeHandler = cancellation(call.context)
			if (beforeHandler) return Result.err(beforeHandler)
			let output: unknown
			try {
				output = await implementation(decoded.value, call.context)
			} catch (error) {
				if (isSignalError(call.context.signal, error)) {
					return Result.err(cancellation(call.context)!)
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
		} finally {
			call.cleanup()
		}
	}
}
