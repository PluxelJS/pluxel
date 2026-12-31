import { setTimeout as nativeDelay } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { CommandRejectedError, defineCommand, Result, type CommandContext } from '../src/index'
import { compileSchema } from '../src/schema'
import { Type } from '../src/typebox'

describe('command execution', () => {
	it('uses four fields, validates wire input, and keeps one Result layer', async () => {
		const config = {
			name: 'text.echo',
			description: 'Return the text.',
			input: Type.Object({ text: Type.String() }),
			execute: ({ text }: { text: string }) => Result.ok(text),
		}
		const command = defineCommand(config)
		config.description = 'Changed later.'
		expect(command.descriptor.description).toBe('Return the text.')
		expect(Object.isFrozen(command.descriptor)).toBe(true)
		const output = await command.execute({ text: 'hi' })
		expect(output.isOk() && output.value).toBe('hi')
		const invalid = await command.execute({ text: 42 } as never)
		expect(invalid.isErr() && invalid.error._tag).toBe('InputValidationError')
		const sparse: string[] = []
		sparse.length = 1
		const nonJson = compileSchema(config.input).validateInput({ text: sparse })
		expect(nonJson).toMatchObject({
			ok: false,
			issues: [
				{
					path: ['text', 0],
					code: 'non_json_value',
					message: 'Value at $.text[0] is not valid JSON: sparse array',
					meta: { reason: 'sparse_array' },
				},
			],
		})
		// @ts-expect-error A known command accepts only its wire input.
		void command.execute({ tetx: 42 })
	})

	it('decodes once, fills defaults, and does not require an output schema', async () => {
		let count = 0
		const numericInput = Type.Transform(Type.String())
			.Decode((value) => {
				count++
				return Number(value)
			})
			.Encode(String)
		const command = defineCommand({
			name: 'number.double',
			description: 'Double the number.',
			input: Type.Object({
				number: numericInput,
				scale: Type.Optional(Type.Number({ default: 2 })),
			}),
			execute({ number, scale }) {
				return Result.ok(number * (scale ?? 1))
			},
		})
		const output = await command.execute({ number: '3' })
		expect(output.isOk() && output.value).toBe(6)
		expect(count).toBe(1)
	})

	it('keeps codec diagnostics local when decoding fails', async () => {
		const secret = 'private parser detail'
		const command = defineCommand({
			name: 'parse.safe',
			description: 'Parse input.',
			input: Type.Object({
				value: Type.Transform(Type.String())
					.Decode(() => {
						throw new Error(secret)
					})
					.Encode(String),
			}),
			execute() {
				return Result.ok()
			},
		})
		const result = await command.execute({ value: 'invalid' })
		expect(result.isErr()).toBe(true)
		if (result.isOk()) return
		expect(result.error).toMatchObject({
			_tag: 'InputValidationError',
			issues: [{ code: 'codec_decode', message: 'Input could not be decoded' }],
		})
		expect(result.error.message).not.toContain(secret)
	})

	it('classifies invalid trusted context before execution', async () => {
		const command = defineCommand({
			name: 'context.safe',
			description: 'Read context.',
			input: Type.Object({}),
			execute() {
				return Result.ok('called')
			},
		})
		const context = Object.defineProperty({}, 'signal', {
			get() {
				throw new Error('broken context')
			},
		}) as CommandContext
		const result = await command.execute({}, context)
		expect(result.isErr() && result.error).toMatchObject({ _tag: 'InternalCommandError' })
	})

	it('preserves business errors and valid results that finish after cancellation', async () => {
		const controller = new AbortController()
		const command = defineCommand({
			name: 'receipt.issue',
			description: 'Return a receipt.',
			input: Type.Object({}),
			async execute(_input, context) {
				await new Promise((resolve) => setTimeout(resolve, 5))
				controller.abort()
				expect(context.signal?.aborted).toBe(true)
				return Result.ok({ receipt: 'committed' })
			},
		})
		const result = await command.execute({}, { signal: controller.signal })
		expect(result.isOk() && result.value).toEqual({ receipt: 'committed' })
		const rejected = defineCommand({
			name: 'receipt.reject',
			description: 'Reject a request.',
			input: Type.Object({}),
			execute() {
				return Result.err(
					new CommandRejectedError({
						reason: 'closed',
						message: 'Closed',
						details: { retryAfter: 30 },
					}),
				)
			},
		})
		const failure = await rejected.execute({})
		expect(failure.isErr() && failure.error).toMatchObject({
			_tag: 'CommandRejectedError',
			reason: 'closed',
			details: { retryAfter: 30 },
		})
	})

	it('classifies faults, invalid Results, and cancellation without hiding unrelated errors', async () => {
		const broken = defineCommand({
			name: 'broken',
			description: 'Throw an error.',
			input: Type.Object({}),
			execute() {
				throw new Error('boom')
			},
		})
		const fault = await broken.execute({})
		expect(fault.isErr() && fault.error).toMatchObject({
			_tag: 'InternalCommandError',
			cause: expect.any(Error),
		})
		const invalid = defineCommand({
			name: 'invalid',
			description: 'Return invalid data.',
			input: Type.Object({}),
			execute() {
				return 1 as never
			},
		})
		const invalidResult = await invalid.execute({})
		expect(invalidResult.isErr()).toBe(true)
		const contradictory = defineCommand({
			name: 'contradictory',
			description: 'Return a contradictory Result shape.',
			input: Type.Object({}),
			execute() {
				return { status: 'ok', value: 'value', isOk: () => false, isErr: () => true } as never
			},
		})
		const contradictoryResult = await contradictory.execute({})
		expect(contradictoryResult.isErr() && contradictoryResult.error._tag).toBe(
			'InternalCommandError',
		)
		const cancelled = await broken.execute({}, { signal: AbortSignal.abort() })
		expect(cancelled.isErr() && cancelled.error._tag).toBe('AbortedError')
		const timedOut = await broken.execute(
			{},
			{ signal: AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')) },
		)
		expect(timedOut.isErr() && timedOut.error._tag).toBe('TimeoutError')
		// @ts-expect-error deadlineMs is removed; pass AbortSignal.timeout(ms) via signal instead.
		void broken.execute({}, { deadlineMs: Date.now() + 1000 })
	})

	it('passes AbortSignal.timeout through the handler signal and waits for cleanup', async () => {
		let cleaned = false
		let markEntered!: () => void
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve
		})
		const command = defineCommand({
			name: 'wait.timeout',
			description: 'Wait until timed out.',
			input: Type.Object({}),
			async execute(_input, context) {
				await new Promise<void>((resolve) => {
					context.signal!.addEventListener('abort', () => resolve(), { once: true })
					markEntered()
				})
				cleaned = true
				throw context.signal!.reason
			},
		})
		const execution = command.execute({}, { signal: AbortSignal.timeout(15) })
		await entered
		expect(cleaned).toBe(false)
		const result = await execution
		expect(cleaned).toBe(true)
		expect(result.isErr() && result.error._tag).toBe('TimeoutError')
	})

	it('retains a timeout through an intermediate AbortSignal.any composition', async () => {
		const inner = defineCommand({
			name: 'wait.innerTimeout',
			description: 'Wait for the inherited timeout.',
			input: Type.Object({}),
			async execute(_input, context) {
				await new Promise<void>((resolve) =>
					context.signal!.addEventListener('abort', () => resolve(), { once: true }),
				)
				throw context.signal!.reason
			},
		})
		const outer = defineCommand({
			name: 'wait.outerTimeout',
			description: 'Pass a composed signal to another Command.',
			input: Type.Object({}),
			execute(_input, context) {
				const bridge = AbortSignal.any([context.signal!, new AbortController().signal])
				return inner.execute({}, { signal: bridge })
			},
		})
		const result = await outer.execute({}, { signal: AbortSignal.timeout(10) })
		expect(result.isErr() && result.error._tag).toBe('TimeoutError')
		const callerAbort = await inner.execute(
			{},
			{ signal: AbortSignal.any([AbortSignal.abort(new Error('Command cancelled by caller'))]) },
		)
		expect(callerAbort.isErr() && callerAbort.error._tag).toBe('AbortedError')
	})

	it('does not abort before a longer AbortSignal.timeout expires', async () => {
		const command = defineCommand({
			name: 'wait.distantTimeout',
			description: 'Observe a non-expired timeout signal.',
			input: Type.Object({}),
			async execute(_input, context) {
				await new Promise((resolve) => setTimeout(resolve, 10))
				return Result.ok(context.signal?.aborted)
			},
		})
		const result = await command.execute({}, { signal: AbortSignal.timeout(30_000) })
		expect(result.isOk() && result.value).toBe(false)
	})

	it('rejects malformed business failures as internal faults', async () => {
		const command = defineCommand({
			name: 'failure.invalid',
			description: 'Return a malformed failure.',
			input: Type.Object({}),
			execute() {
				return Result.err({
					_tag: 'CommandRejectedError',
					reason: 'closed',
					message: 'Closed',
				} as never)
			},
		})
		const result = await command.execute({})
		expect(result.isErr() && result.error._tag).toBe('InternalCommandError')
	})

	it('checks input examples at definition without decoding them', () => {
		let decoded = 0
		const text = Type.Transform(Type.String())
			.Decode((value) => {
				decoded++
				return value
			})
			.Encode(String)
		expect(() =>
			defineCommand({
				name: 'example.valid',
				description: 'Validate an example.',
				input: Type.Object({ text }, { examples: [{ text: 'hello' }] }),
				execute() {
					return Result.ok()
				},
			}),
		).not.toThrow()
		expect(decoded).toBe(0)
		expect(() =>
			defineCommand({
				name: 'example.invalid',
				description: 'Reject an invalid example.',
				input: Type.Object({ text }, { examples: [{ text: 42 }] }),
				execute() {
					return Result.ok()
				},
			}),
		).toThrow('example')
	})

	it('requires context when a command declares additional fields', async () => {
		interface NoteContext extends CommandContext {
			actorId: string
		}
		const command = defineCommand({
			name: 'note.read',
			description: 'Read a note.',
			input: Type.Object({ id: Type.String() }),
			execute({ id }, context: NoteContext) {
				return Result.ok(`${context.actorId}:${id}`)
			},
		})
		// @ts-expect-error NoteContext is required.
		void command.execute({ id: 'x' })
		const result = await command.execute({ id: 'x' }, { actorId: 'alice' })
		expect(result.isOk() && result.value).toBe('alice:x')
	})
})

it('classifies real Node AbortError wrappers and native timeout signals', async () => {
	const command = defineCommand({
		name: 'wait.native',
		description: 'Wait with the native timers API.',
		input: Type.Object({}),
		async execute(_input, { signal }) {
			await nativeDelay(30_000, undefined, { signal })
			return Result.ok(null)
		},
	})
	const controller = new AbortController()
	const interrupted = command.execute({}, { signal: controller.signal })
	controller.abort(new Error('Caller stopped'))
	await expect(interrupted).resolves.toMatchObject({
		error: { _tag: 'AbortedError', message: 'Command cancelled' },
	})
	await expect(command.execute({}, { signal: AbortSignal.timeout(5) })).resolves.toMatchObject({
		error: { _tag: 'TimeoutError', message: 'Command timed out' },
	})
})
