import { describe, expect, it } from 'vitest'
import { Type as UpstreamType } from '@sinclair/typebox'
import { TaggedError, type AnyTaggedError } from 'better-result'
import {
	CommandRejectedError,
	DependencyError,
	ForbiddenError,
	InternalCommandError,
	Result,
} from '../src/index'
import { preparePublishedCommand } from '../src/define'
import { assertCommandWireSchema } from '../src/wire-schema'
import type {
	CommandContext,
	CommandObjectSchema,
	PublishedCommandConfig,
	CommandSchema,
	CommandWire,
} from '../src/types'
import { Type } from '../src/typebox'

function bindTestCommand<
	I extends CommandObjectSchema,
	O extends CommandSchema,
	E extends AnyTaggedError = never,
>(config: PublishedCommandConfig<I, O, CommandContext, E>) {
	const { execute, ...definition } = config
	const { descriptor, invoke } = preparePublishedCommand<I, O, CommandContext, E>(definition)
	return {
		name: descriptor.name,
		descriptor,
		execute: (input: CommandWire<I>) => invoke(input, {}, execute),
	}
}

describe('published command wire contract', () => {
	it('checks and copies the encoded output before resolving, preserving typed readonly handler data', async () => {
		const stored: readonly string[] = ['上海']
		const command = bindTestCommand({
			name: 'forecast',
			description: 'Forecast.',
			input: Type.Object({ city: Type.String() }),
			output: Type.Object({ cities: Type.Array(Type.String()) }),
			cli: { positionals: ['city'] },
			annotations: { effect: 'read' },
			execute: () => Result.ok({ cities: stored }),
		})
		const result = await command.execute({ city: '上海' })
		const value = result.unwrap()
		value.cities.push('海口')
		expect(stored).toEqual(['上海'])
		expect(command.descriptor.outputSchema).toMatchObject({
			properties: { cities: { type: 'array' } },
		})
		expect(command.descriptor.cli).toEqual({ positionals: ['city'] })
	})
	it('executes named and pointer references with detached defaults and opaque examples', async () => {
		const input = Type.Object({
			named: Type.String({ $id: 'City', default: '上海' }),
			referenced: Type.Ref('City'),
			pointed: Type.Ref('#/properties/named'),
			metadata: Type.Optional(Type.Unknown({ examples: [{ $ref: 'not a schema' }] })),
		})
		const command = bindTestCommand({
			name: 'refs',
			description: 'References.',
			input,
			output: Type.String(),
			annotations: { effect: 'read' },
			execute: ({ pointed }) => Result.ok(String(pointed)),
		})
		const valid = await command.execute({ named: 'a', referenced: 'b', pointed: 'c' })
		const invalid = await command.execute({ named: 'a', referenced: 'b', pointed: 3 })
		expect(valid.unwrap()).toBe('c')
		expect(invalid.isErr()).toBe(true)
	})
	it('enforces scalar enum and const options from the wire schema on both sides', async () => {
		const command = bindTestCommand({
			name: 'enum',
			description: 'Enum.',
			input: Type.Object({ kind: Type.String({ enum: ['first', 'second'] }) }),
			output: Type.String({ const: 'first' }),
			annotations: { effect: 'read' },
			execute: ({ kind }) => Result.ok(kind),
		})
		const rejected = await command.execute({ kind: 'other' })
		const wrongOutput = await command.execute({ kind: 'second' })
		const valid = await command.execute({ kind: 'first' })
		expect(rejected.isErr() && rejected.error._tag).toBe('InputValidationError')
		expect(wrongOutput.isErr() && wrongOutput.error._tag).toBe('OutputEncodingError')
		expect(valid.unwrap()).toBe('first')
		expect(command.descriptor.outputSchema).toEqual({ const: 'first', type: 'string' })
	})
	it('rejects non-descending reference cycles and conflicting constraints with a schema path', () => {
		for (const bad of [
			{ $ref: '#' },
			{ anyOf: [{ type: 'string' }, { $ref: '#' }] },
			{ $ref: 'A', $defs: { A: { $id: 'A', $ref: 'B' }, B: { $id: 'B', $ref: 'A' } } },
			{ type: 'integer', const: '1' },
			{ anyOf: [{ type: 'integer' }], type: 'string' },
			{
				type: 'object',
				properties: { n: { type: 'number' } },
				additionalProperties: { type: 'string' },
			},
		]) {
			expect(() => assertCommandWireSchema(bad, 'contract', 'output')).toThrow(
				expect.objectContaining({
					_tag: 'CommandConfigError',
					details: { command: 'contract', field: 'output', path: expect.any(Array) },
				}),
			)
		}
		expect(() =>
			bindTestCommand({
				name: 'cycle',
				description: 'Cycle.',
				input: Type.Object({}),
				output: Type.Ref('#'),
				annotations: { effect: 'read' },
				execute: () => Result.ok(null),
			}),
		).toThrow(
			expect.objectContaining({ details: { command: 'cycle', field: 'output', path: ['$ref'] } }),
		)
	})
	it('runs recursive object and array wire contracts', async () => {
		const output = Type.Recursive((self) =>
			Type.Union([Type.String(), Type.Object({ child: self }), Type.Array(self)]),
		)
		const operation = bindTestCommand({
			name: 'tree',
			description: 'Tree.',
			input: Type.Object({}),
			output,
			annotations: { effect: 'read' },
			execute: () => Result.ok({ child: [{ child: 'leaf' }] }),
		})
		const result = await operation.execute({})
		expect(result.unwrap()).toEqual({ child: [{ child: 'leaf' }] })
	})

	it('diagnoses invalid encoded values at the command and field', async () => {
		const command = bindTestCommand({
			name: 'write',
			description: 'Write.',
			input: Type.Object({}),
			output: Type.Object({ count: Type.Number() }),
			annotations: { effect: 'write' },
			// @ts-expect-error output schema fixes the handler result.
			execute: () => Result.ok({ count: 'one' }),
		})
		const result = await command.execute({})
		expect(result.isErr() && result.error).toMatchObject({
			_tag: 'OutputEncodingError',
			cause: { command: 'write', issues: [{ path: ['count'] }] },
		})
	})
	it('keeps JSON metadata opaque and rejects dangling references or unsupported schemas before publication', () => {
		const descriptor = {
			type: 'object',
			properties: { city: { $ref: '#/$defs/City' } },
			$defs: { City: { type: 'string' } },
			examples: [{ city: { $ref: 'not a schema reference' } }],
		}
		expect(() => assertCommandWireSchema(descriptor, 'test', 'input')).not.toThrow()
		expect(() => assertCommandWireSchema({ ...descriptor, $defs: {} }, 'test', 'input')).toThrow(
			'unresolved schema reference',
		)
		expect(() =>
			bindTestCommand({
				name: 'write',
				description: 'Write.',
				input: Type.Object({}),
				output: UpstreamType.Tuple([Type.String()]),
				annotations: { effect: 'write' },
				execute: () => Result.ok(['a'] as const),
			}),
		).toThrow(expect.objectContaining({ _tag: 'CommandConfigError' }))
	})
})

it('executes imported object inputs and reuses recursive schemas with one embedded ID', async () => {
	const imported = Type.Module({ Input: Type.Object({ text: Type.String() }) }).Import('Input')
	const echo = bindTestCommand({
		name: 'echo',
		description: 'Echo imported text.',
		input: imported,
		output: Type.String(),
		annotations: { effect: 'read' },
		execute: ({ text }) => Result.ok(text),
	})
	const echoed = await echo.execute({ text: 'imported' })
	expect(echoed.unwrap()).toBe('imported')

	const tree = Type.Recursive(
		(self) => Type.Object({ text: Type.String(), child: Type.Optional(self) }),
		{
			$id: 'Tree',
		},
	)
	const input = Type.Object({ before: tree, after: tree })
	const command = bindTestCommand({
		name: 'compare',
		description: 'Compare trees.',
		input,
		output: Type.Boolean(),
		annotations: { effect: 'read' },
		execute: ({ before, after }) => Result.ok(before.text === after.child?.text),
	})
	const evaluated = await command.execute({
		before: { text: 'a' },
		after: { text: 'b', child: { text: 'a' } },
	})
	expect(evaluated.unwrap()).toBe(true)
	expect(JSON.stringify(command.descriptor.inputSchema).match(/"\$id":"Tree"/g)).toHaveLength(1)
	expect(() =>
		assertCommandWireSchema(command.descriptor.inputSchema, command.name, 'input'),
	).not.toThrow()
})

it('preserves declared domain failures and carries ordinary rejection details', async () => {
	class ProjectNotFound extends TaggedError('project_not_found')<{
		readonly project: string
		readonly message: string
	}> {
		override readonly name = 'ProjectNotFound'
		readonly code = 'project_not_found'
	}
	const missing = new ProjectNotFound({ project: 'A', message: 'Project not found' })
	const refused = new CommandRejectedError({
		reason: 'closed',
		message: 'Could not process the request',
		details: { runId: 'run-1' },
	})
	const command = bindTestCommand({
		name: 'reject',
		description: 'Return details when rejected.',
		input: Type.Object({ missing: Type.Boolean() }),
		output: Type.Null(),
		annotations: { effect: 'read' },
		errors: [ProjectNotFound],
		execute: (input) => Result.err(input.missing ? missing : refused),
	})
	const missingResult = await command.execute({ missing: true })
	const refusedResult = await command.execute({ missing: false })
	expect(missingResult.isErr() && missingResult.error).toBe(missing)
	expect(refusedResult.isErr() && refusedResult.error).toBe(refused)
	const undeclared = bindTestCommand({
		name: 'reject.undeclared',
		description: 'Return an undeclared domain failure.',
		input: Type.Object({}),
		output: Type.Null(),
		annotations: { effect: 'read' },
		// @ts-expect-error Domain failures must be declared.
		execute: () => Result.err(missing),
	})
	const invalid = await undeclared.execute({})
	expect(invalid.isErr() && invalid.error).toBeInstanceOf(InternalCommandError)
})

it('validates dictionary values using a normalized additionalProperties schema', async () => {
	const dictionary = Type.Record(Type.String(), Type.Integer())
	const operation = bindTestCommand({
		name: 'counts',
		description: 'Return counts.',
		input: Type.Composite([
			Type.Object({ counts: dictionary }),
			Type.Object({ ready: Type.Boolean() }),
		]),
		output: dictionary,
		annotations: { effect: 'read' },
		execute: ({ counts }) => Result.ok(counts),
	})
	expect(operation.descriptor.outputSchema).toEqual({
		type: 'object',
		properties: {},
		additionalProperties: { type: 'integer' },
	})
	const executed = await operation.execute({ counts: { 'north\neast': 3 }, ready: true })
	expect(executed.unwrap()).toEqual({ 'north\neast': 3 })
	expect(await operation.execute({ counts: { invalid: 1.2 }, ready: false })).toMatchObject({
		error: { _tag: 'InputValidationError' },
	})
	expect(await operation.execute({ counts: {}, ready: false, extra: true } as never)).toMatchObject(
		{
			error: { _tag: 'InputValidationError' },
		},
	)
})

it('recognizes equivalent tagged retryable failures with an explicit undefined', () => {
	for (const [type, tag] of [
		[ForbiddenError, 'ForbiddenError'],
		[DependencyError, 'DependencyError'],
	] as const) {
		class Failure extends TaggedError(tag)<{ message: string; retryable?: boolean | undefined }> {}
		expect(type.is(new Failure({ message: 'Unavailable', retryable: undefined }))).toBe(true)
		expect(type.is(new Failure({ message: 'Unavailable', retryable: 'yes' as never }))).toBe(false)
	}
})
