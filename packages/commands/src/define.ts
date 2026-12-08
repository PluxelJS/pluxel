import { Result, type AnyTaggedError, type Result as BetterResult } from 'better-result'
import { compileCommand, compileCommandSchema } from './compile'
import { assertPublishedTypeBoxSchema } from './wire-schema'
import { deepFreeze } from './internal/freeze'
import type { CompiledSchema, JsonValidator } from './schema'
import { normalizeRequiredContexts } from './internal/required-contexts'
import { isCommandFailureData, isCommandResult } from './internal/result'
import { abortSignalFailure, isSignalAborted, isSignalError, signalReason } from './internal/signal'
import {
	InputValidationError,
	InternalCommandError,
	OutputEncodingError,
	TimeoutError,
	type CommandErrorClass,
	type CommandFailure,
} from './failures'
import {
	CommandError,
	type Command,
	type CommandContext,
	type CommandContextArgs,
	type CommandDescriptor,
	type Schema,
	type PublishedCommandDescriptor,
	type PublishedCommandConfig,
	type DefineCommandConfig,
	type Infer,
	type ObjectSchema,
	type ValidationIssue,
	type Wire,
} from './types'

const maxTimerDelayMs = 2_147_483_647

function inputFailure(issues: readonly ValidationIssue[], cause?: unknown): InputValidationError {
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

export function defineCommand<
	SIn extends ObjectSchema,
	O,
	Ctx extends CommandContext = CommandContext,
>(config: DefineCommandConfig<SIn, O, Ctx>): Command<Wire<SIn>, O, Ctx> {
	const { execute, ...definition } = config
	const compiled = compileCommand(definition)
	const invoke = compileExecution<SIn, O, Ctx>(compiled.descriptor.name, compiled.input)
	return executable(compiled.descriptor, invoke, execute)
}

/** Compile one generation's business member and validate its detached JSON output inside execute. */
export function definePublishedCommand<
	SIn extends ObjectSchema,
	SOut extends Schema,
	Ctx extends CommandContext = CommandContext,
	E extends AnyTaggedError = never,
>(
	config: PublishedCommandConfig<SIn, SOut, Ctx, E>,
): Command<Wire<SIn>, Wire<SOut>, Ctx, E> & { readonly descriptor: PublishedCommandDescriptor } {
	const { execute, ...definition } = config
	const { descriptor, invoke } = preparePublishedCommand<SIn, SOut, Ctx, E>(definition)
	return executable(descriptor, invoke, execute)
}

/** Compile one wire boundary. Each invocation supplies its own implementation and call context. */
export function preparePublishedCommand<
	SIn extends ObjectSchema,
	SOut extends Schema,
	Ctx extends CommandContext,
	E extends AnyTaggedError = never,
>(config: Omit<PublishedCommandConfig<SIn, SOut, Ctx, E>, 'execute'>) {
	const { output, requiredContexts, errors, ...definition } = config
	if (!output)
		throw new CommandError('COMMAND_CONFIG', 'Published commands require an output schema', {
			details: { command: config.name, field: 'output' },
		})
	assertPublishedTypeBoxSchema(config.input, config.name, 'input')
	assertPublishedTypeBoxSchema(output, config.name, 'output')
	const compiled = compileCommand(definition)
	const plan = compileCommandSchema(output, config.name, 'output')
	const contexts = normalizeRequiredContexts(requiredContexts, config.name)
	if (
		errors !== undefined &&
		(!Array.isArray(errors) ||
			[...errors].some(
				(error) =>
					typeof error !== 'function' ||
					!(error.prototype instanceof Error) ||
					typeof error.prototype.toJSON !== 'function',
			))
	)
		throw new CommandError('COMMAND_CONFIG', 'Expected tagged error classes', {
			details: { command: config.name, field: 'errors' },
		})
	const descriptor = deepFreeze({
		...compiled.descriptor,
		outputSchema: plan.jsonSchema,
		...(contexts ? { requiredContexts: contexts } : {}),
	})
	return {
		descriptor,
		invoke: compileExecution<SIn, Wire<SOut>, Ctx, E>(
			descriptor.name,
			compiled.input,
			plan.validateOutput,
			errors && [...errors],
		),
	}
}

type Handler<I extends ObjectSchema, C extends CommandContext> = (
	input: Infer<I>,
	context: C,
) => unknown

function executable<
	I extends ObjectSchema,
	O,
	C extends CommandContext,
	D extends CommandDescriptor,
	E extends AnyTaggedError,
>(
	descriptor: D,
	invoke: (
		candidate: Wire<I>,
		context: C,
		handler: Handler<I, C>,
	) => Promise<BetterResult<O, CommandFailure | E>>,
	handler: Handler<I, C>,
): Command<Wire<I>, O, C, E> & { readonly descriptor: D } {
	if (typeof handler !== 'function')
		throw new CommandError('COMMAND_CONFIG', 'Invalid command configuration', {
			message: 'Command execute must be a function',
			details: { field: 'execute' },
		})
	return Object.freeze({
		name: descriptor.name,
		descriptor,
		execute: (input: Wire<I>, ...args: CommandContextArgs<C>) =>
			invoke(input, (args[0] ?? {}) as C, handler),
	})
}

function compileExecution<
	SIn extends ObjectSchema,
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
		candidate: Wire<SIn>,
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
			const validated = input.validateInput(candidate)
			if (validated.ok !== true) return Result.err(inputFailure(validated.issues))
			let decoded: Infer<SIn>
			try {
				decoded = input.decode(validated.value)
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
			const beforeHandler = cancellation(call.context)
			if (beforeHandler) return Result.err(beforeHandler)
			let output: unknown
			try {
				output = await implementation(decoded, call.context)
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
