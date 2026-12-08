import { describe, expect, it } from 'vitest'
import { Type as UpstreamType } from '@sinclair/typebox'
import { TaggedError } from 'better-result'
import { CommandRejectedError, InternalCommandError, Result } from '../src/index'
import { definePublishedCommand, assertCommandWireSchema } from '../src/internal'
import { Type, obj } from '../src/typebox'

describe('published command wire contract', () => {
	it('checks and copies the encoded output before resolving, preserving typed readonly handler data', async () => {
		const stored: readonly string[] = ['上海']
		const command = definePublishedCommand({
			name: 'forecast',
			description: 'Forecast.',
			input: obj({ city: Type.String() }),
			output: obj({ cities: Type.Array(Type.String()) }),
			cli: { positionals: ['city'] },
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
		const input = obj({
			named: Type.String({ $id: 'City', default: '上海' }),
			referenced: Type.Ref('City'),
			pointed: Type.Ref('#/properties/named'),
			metadata: Type.Optional(Type.Unknown({ examples: [{ $ref: 'not a schema' }] })),
		})
		const command = definePublishedCommand({
			name: 'refs',
			description: 'References.',
			input,
			output: Type.String(),
			execute: ({ pointed }) => Result.ok(String(pointed)),
		})
		const valid = await command.execute({ named: 'a', referenced: 'b', pointed: 'c' })
		const invalid = await command.execute({ named: 'a', referenced: 'b', pointed: 3 })
		expect(valid.unwrap()).toBe('c')
		expect(invalid.isErr()).toBe(true)
	})
	it('enforces scalar enum and const options from the wire schema on both sides', async () => {
		const command = definePublishedCommand({
			name: 'enum',
			description: 'Enum.',
			input: obj({ kind: Type.String({ enum: ['first', 'second'] }) }),
			output: Type.String({ const: 'first' }),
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
					code: 'COMMAND_CONFIG',
					details: { command: 'contract', field: 'output', path: expect.any(Array) },
				}),
			)
		}
		expect(() =>
			definePublishedCommand({
				name: 'cycle',
				description: 'Cycle.',
				input: obj({}),
				output: Type.Ref('#'),
				execute: () => Result.ok(null),
			}),
		).toThrow(
			expect.objectContaining({ details: { command: 'cycle', field: 'output', path: ['$ref'] } }),
		)
	})
	it('runs recursive object and array wire contracts', async () => {
		const output = Type.Recursive((self) =>
			Type.Union([Type.String(), obj({ child: self }), Type.Array(self)]),
		)
		const operation = definePublishedCommand({
			name: 'tree',
			description: 'Tree.',
			input: obj({}),
			output,
			execute: () => Result.ok({ child: [{ child: 'leaf' }] }),
		})
		const result = await operation.execute({})
		expect(result.unwrap()).toEqual({ child: [{ child: 'leaf' }] })
	})

	it('diagnoses invalid encoded values at the command and field', async () => {
		const command = definePublishedCommand({
			name: 'write',
			description: 'Write.',
			input: obj({}),
			output: obj({ count: Type.Number() }),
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
			definePublishedCommand({
				name: 'write',
				description: 'Write.',
				input: obj({}),
				output: UpstreamType.Tuple([Type.String()]),
				execute: () => Result.ok(['a'] as const),
			}),
		).toThrow(expect.objectContaining({ code: 'COMMAND_CONFIG' }))
	})
})

it('executes imported object inputs and reuses recursive schemas with one embedded ID', async () => {
	const imported = Type.Module({ Input: obj({ text: Type.String() }) }).Import('Input')
	const echo = definePublishedCommand({
		name: 'echo',
		description: 'Echo imported text.',
		input: imported,
		output: Type.String(),
		execute: ({ text }) => Result.ok(text),
	})
	const echoed = await echo.execute({ text: 'imported' })
	expect(echoed.unwrap()).toBe('imported')

	const tree = Type.Recursive((self) => obj({ text: Type.String(), child: Type.Optional(self) }), {
		$id: 'Tree',
	})
	const input = obj({ before: tree, after: tree })
	const command = definePublishedCommand({
		name: 'compare',
		description: 'Compare trees.',
		input,
		output: Type.Boolean(),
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
	class ProjectNotFound extends TaggedError('ProjectNotFound')<{
		readonly project: string
		readonly message: string
	}> {}
	const missing = new ProjectNotFound({ project: 'A', message: 'Project not found' })
	const refused = new CommandRejectedError({
		reason: 'closed',
		message: 'Could not process the request',
		details: { runId: 'run-1' },
	})
	const command = definePublishedCommand({
		name: 'reject',
		description: 'Return details when rejected.',
		input: obj({ missing: Type.Boolean() }),
		output: Type.Null(),
		errors: [ProjectNotFound],
		execute: (input) => Result.err(input.missing ? missing : refused),
	})
	const missingResult = await command.execute({ missing: true })
	const refusedResult = await command.execute({ missing: false })
	expect(missingResult.isErr() && missingResult.error).toBe(missing)
	expect(refusedResult.isErr() && refusedResult.error).toBe(refused)
	const undeclared = definePublishedCommand({
		name: 'reject.undeclared',
		description: 'Return an undeclared domain failure.',
		input: obj({}),
		output: Type.Null(),
		// @ts-expect-error Domain failures must be declared.
		execute: () => Result.err(missing),
	})
	const invalid = await undeclared.execute({})
	expect(invalid.isErr() && invalid.error).toBeInstanceOf(InternalCommandError)
})
