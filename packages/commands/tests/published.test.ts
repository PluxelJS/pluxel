import { describe, expect, it } from 'vitest'
import { Result } from '../src/index'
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
		expect(rejected.isErr() && rejected.error.code).toBe('INPUT_VALIDATION')
		expect(wrongOutput.isErr() && wrongOutput.error.code).toBe('OUTPUT_ENCODING')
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
			code: 'OUTPUT_ENCODING',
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
				output: Type.Tuple([Type.String()]),
				execute: () => Result.ok(['a'] as const),
			}),
		).toThrow(expect.objectContaining({ code: 'COMMAND_CONFIG' }))
	})
})
