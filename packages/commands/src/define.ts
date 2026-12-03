import { Result, type Result as BetterResult } from 'better-result'
import { compileCommand, compileCommandSchema } from './compile'
import { assertPublishedTypeBoxSchema } from './wire-schema'
import { deepFreeze } from './internal/freeze'
import type { CompiledSchema, JsonValidator } from './schema'
import { isCommandResult } from './internal/result'
import { abortSignalFailure, isSignalAborted, isSignalError, signalReason } from './internal/signal'
import {
	CommandError,
	type Command,
	type CommandContext,
	type CommandContextArgs,
	type CommandDescriptor,
	type Schema,
	type PublishedCommandDescriptor,
	type PublishedCommandConfig,
	type CommandFailure,
	type CommandJsonValue,
	type DefineCommandConfig,
	type Infer,
	type ObjectSchema,
	type ValidationIssue,
	type Wire,
} from './types'

const maxTimerDelayMs = 2_147_483_647

function failure(code: CommandFailure['code'], message: string, cause?: unknown): CommandFailure {
	return { code, message, ...(cause === undefined ? {} : { cause }) } as CommandFailure
}

function inputFailure(issues: readonly ValidationIssue[], cause?: unknown): CommandFailure {
	return {
		code: 'INPUT_VALIDATION',
		message: 'Invalid command input',
		issues: issues.map(({ path, code, message }) => ({
			...(path ? { path } : {}),
			...(code ? { code } : {}),
			message,
		})),
		...(cause === undefined ? {} : { cause }),
	}
}

function cancellation(context: CommandContext): CommandFailure | undefined {
	if (context.signal && isSignalAborted(context.signal)) {
		const code = abortSignalFailure(context.signal)
		return failure(
			code,
			code === 'TIMEOUT' ? 'Command timed out' : 'Command cancelled',
			signalReason(context.signal),
		)
	}
	if (context.deadlineMs !== undefined && Date.now() >= context.deadlineMs) {
		return failure('TIMEOUT', 'Command timed out')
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
			error: failure('INTERNAL', 'Invalid command context deadline'),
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
>(
	config: PublishedCommandConfig<SIn, SOut, Ctx>,
): Command<Wire<SIn>, Wire<SOut>, Ctx> & { readonly descriptor: PublishedCommandDescriptor } {
	const { execute, ...definition } = config
	const { descriptor, invoke } = preparePublishedCommand<SIn, SOut, Ctx>(definition)
	return executable(descriptor, invoke, execute)
}

/** Compile one wire boundary. Each invocation supplies its own implementation and call context. */
export function preparePublishedCommand<
	SIn extends ObjectSchema,
	SOut extends Schema,
	Ctx extends CommandContext,
>(config: Omit<PublishedCommandConfig<SIn, SOut, Ctx>, 'execute'>) {
	const { output, rejectionDetails, ...definition } = config
	if (!output)
		throw new CommandError('COMMAND_CONFIG', 'Published commands require an output schema', {
			details: { command: config.name, field: 'output' },
		})
	assertPublishedTypeBoxSchema(config.input, config.name, 'input')
	assertPublishedTypeBoxSchema(output, config.name, 'output')
	if (rejectionDetails) assertPublishedTypeBoxSchema(rejectionDetails, config.name, 'output')
	const compiled = compileCommand(definition)
	const plan = compileCommandSchema(output, config.name, 'output')
	const rejection =
		rejectionDetails && compileCommandSchema(rejectionDetails, config.name, 'output')
	const descriptor = deepFreeze({
		...compiled.descriptor,
		outputSchema: plan.jsonSchema,
		...(rejection ? { rejectionDetailsSchema: rejection.jsonSchema } : {}),
	})
	return {
		descriptor,
		invoke: compileExecution<SIn, Wire<SOut>, Ctx>(
			descriptor.name,
			compiled.input,
			plan.validateOutput,
			rejection?.validateOutput,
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
>(
	descriptor: D,
	invoke: (
		candidate: Wire<I>,
		context: C,
		handler: Handler<I, C>,
	) => Promise<BetterResult<O, CommandFailure>>,
	handler: Handler<I, C>,
): Command<Wire<I>, O, C> & { readonly descriptor: D } {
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

function compileExecution<SIn extends ObjectSchema, O, Ctx extends CommandContext>(
	name: string,
	input: CompiledSchema<SIn>,
	validateOutput?: JsonValidator<O>,
	validateRejection?: JsonValidator<unknown>,
) {
	return async (
		candidate: Wire<SIn>,
		context: Ctx,
		implementation: Handler<SIn, Ctx>,
	): Promise<BetterResult<O, CommandFailure>> => {
		let call: ReturnType<typeof invocationContext<Ctx>>
		try {
			call = invocationContext(context)
		} catch (error) {
			return Result.err(failure('INTERNAL', 'Invalid command context', error))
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
				return Result.err(failure('INTERNAL', 'Command failed', error))
			}
			if (!isCommandResult(output))
				return Result.err(failure('INTERNAL', 'Command returned an invalid Result', output))
			if (
				validateOutput &&
				output.isErr() &&
				output.error.code === 'REJECTED' &&
				output.error.details !== undefined
			) {
				const checked = validateRejection?.(output.error.details)
				if (!checked?.ok)
					return Result.err(
						failure('OUTPUT_ENCODING', 'Command returned invalid rejection details'),
					)
				return Result.err({ ...output.error, details: checked.value as CommandJsonValue })
			}
			if (validateOutput && output.isOk()) {
				const checked = validateOutput(output.value)
				if (checked.ok !== true)
					return Result.err(
						failure('OUTPUT_ENCODING', 'Command returned an invalid output', {
							command: name,
							issues: checked.issues,
						}),
					)
				return Result.ok(checked.value)
			}
			return output as BetterResult<O, CommandFailure>
		} catch (error) {
			return Result.err(failure('INTERNAL', 'Command failed', error))
		} finally {
			call.cleanup()
		}
	}
}
