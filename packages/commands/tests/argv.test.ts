import { describe, expect, it } from 'vitest'
import { defineCommand, Result } from '../src/index'
import { createArgvRouter } from '../src/argv'
import { Type } from '../src/typebox'

describe('argv routing', () => {
	it('parses a candidate and executes through the command Result boundary', async () => {
		const echo = defineCommand({
			name: 'text.echo',
			description: 'Return text.',
			input: Type.Object({ text: Type.String() }),
			execute({ text }) {
				return Result.ok(text)
			},
		})
		const router = createArgvRouter()
		using binding = router.bind(echo, {
			routes: ['text echo'],
			cli: { tail: { mode: 'text', key: 'text' } },
		})
		const resolved = router.resolve('text echo hello world')!
		expect(router.commandAt('TEXT echo')).toBe(resolved.command)
		expect(router.commandAt('text')).toBeUndefined()
		expect(router.commandAt('text echo hello')).toBeUndefined()
		expect(resolved.candidate).toEqual({ text: 'hello world' })
		const source = 'text echo  "hello world"  '
		expect(router.resolve(source)?.raw).toBe(source)
		const tokens = ['text', 'echo', ' hello world ']
		const fromTokens = router.resolve(tokens)!
		tokens.pop()
		expect(fromTokens.raw).toEqual(['text', 'echo', ' hello world '])
		expect(Object.isFrozen(fromTokens.raw)).toBe(true)
		const result = await resolved.command.execute(resolved.candidate)
		expect(result.isOk() && result.value).toBe('hello world')
		binding.dispose()
		expect(router.resolve('text echo hello world')).toBeUndefined()
	})

	it('keeps syntax failures in the argv boundary', () => {
		const echo = defineCommand({
			name: 'text.echo',
			description: 'Return text.',
			input: Type.Object({ text: Type.String() }),
			execute({ text }) {
				return Result.ok(text)
			},
		})
		const router = createArgvRouter()
		router.bind(echo, { routes: ['echo'] })
		expect(() => router.bind(echo, { routes: [''] })).toThrow('Invalid command route')
		expect(() => router.resolve('echo --unknown x')).toThrow('Unknown')
	})
})

describe('command defaults and mount overrides', () => {
	const forecast = defineCommand({
		name: 'forecast',
		description: 'Temperature.',
		input: Type.Object({ city: Type.String() }),
		cli: { routes: ['weather forecast', 'wx'], positionals: ['city'] },
		execute: ({ city }) => Result.ok(city),
	})
	it('inherits paths and layout independently and removes only a single mount', async () => {
		const router = createArgvRouter()
		using _first = router.bind(forecast)
		const billed = defineCommand({
			name: 'forecast',
			description: 'Estimate fees.',
			input: Type.Object({ amount: Type.Number() }),
			cli: { positionals: ['amount'] },
			execute: ({ amount }) => Result.ok(amount),
		})
		using billing = router.bind(billed, {
			routes: ['billing forecast'],
			description: 'Bill.',
			cli: {},
		})
		expect(router.list().map((entry) => [entry.usage, entry.description])).toEqual([
			['billing forecast --amount <number>', 'Bill.'],
			['weather forecast <city>', 'Temperature.'],
		])
		expect(router.resolve('wx 上海')?.candidate).toEqual({ city: '上海' })
		expect(router.resolve('billing forecast --amount=12')?.candidate).toEqual({ amount: 12 })
		expect(() => router.bind(billed, { routes: ['new prefix', 'wx'] })).toThrow('already bound')
		expect(router.resolve('new prefix')).toBeUndefined()
		billing.dispose()
		expect(router.resolve('billing forecast')).toBeUndefined()
		const resolved = router.resolve('weather forecast 海口')!
		const result = await resolved.command.execute(resolved.candidate)
		expect(result.unwrap()).toBe('海口')
	})
	it('keeps authored flags, arrays, JSON, positional defaults, and immutable help consistent', () => {
		const aliases = ['c']
		const definition = defineCommand({
			name: 'items',
			description: 'Inspect items.',
			input: Type.Object({
				city: Type.String(),
				ids: Type.Array(Type.Number()),
				rows: Type.Array(Type.Object({ v: Type.Number() })),
				scope: Type.Object({ team: Type.String() }),
				enabled: Type.Optional(Type.Boolean()),
			}),
			cli: { options: { city: { aliases } } },
			execute: () => Result.ok(),
		})
		aliases.push('changed')
		const router = createArgvRouter()
		using _mount = router.bind(definition)
		expect(
			router.resolve([
				'items',
				'-c',
				'上海',
				'--ids',
				'1',
				'--ids',
				'2',
				'--rows',
				'[{"v":3}]',
				'--scope',
				'{"team":"x"}',
				'--enabled',
			])?.candidate,
		).toEqual({ city: '上海', ids: [1, 2], rows: [{ v: 3 }], scope: { team: 'x' }, enabled: true })
		expect(router.list()[0]?.parameters[0]?.aliases).toEqual(['c'])
		expect(Object.isFrozen(definition.descriptor.cli?.options)).toBe(true)
		// @ts-expect-error Unknown layout field cannot be declared against a known input schema.
		expect(() => router.bind(definition, { cli: { positionals: ['missing'] } })).toThrow(
			'Unknown input field',
		)
	})
	it('replaces layout without changing inherited paths and applies -- before a tail', () => {
		const router = createArgvRouter()
		using text = router.bind(forecast, { cli: { tail: { key: 'city', mode: 'text' } } })
		expect(router.resolve('wx -- --long tail')?.candidate).toEqual({ city: '--long tail' })
		text.dispose()
		using _asJson = router.bind(forecast, { cli: { tail: { key: 'city', mode: 'json' } } })
		expect(router.resolve('weather forecast "上海"')?.candidate).toEqual({ city: '上海' })
		expect(() => router.resolve('wx {')).toThrow(
			expect.objectContaining({ _tag: 'ArgumentSyntaxError' }),
		)
	})
})

it('leaves free text untouched after option and positional structure', () => {
	const command = defineCommand({
		name: 'note',
		description: 'Record literal text.',
		input: Type.Object({
			verbose: Type.Optional(Type.Boolean()),
			count: Type.Integer(),
			text: Type.String(),
		}),
		cli: { positionals: ['count'], tail: { mode: 'text', key: 'text' } },
		execute: (value) => Result.ok(value),
	})
	const child = defineCommand({
		name: 'note.read',
		description: 'Read a note.',
		input: Type.Object({}),
		execute: () => Result.ok(null),
	})
	const router = createArgvRouter()
	using _note = router.bind(command)
	using _read = router.bind(child, { routes: ['note read'] })
	expect(router.resolve("note --verbose -5 don't panic  ")?.candidate).toEqual({
		verbose: true,
		count: -5,
		text: "don't panic  ",
	})
	expect(router.resolve('note --NO-VERBOSE 0 C:\\foo\\')?.candidate).toEqual({
		verbose: false,
		count: 0,
		text: 'C:\\foo\\',
	})
	expect(router.resolve(['note', '--verbose=false', '0', ' text '])?.candidate).toEqual({
		verbose: false,
		count: 0,
		text: ' text ',
	})
	expect(router.resolve('note read')?.route).toEqual('note read')
})

it('rejects empty numeric values and options accidentally presented as another value', () => {
	const command = defineCommand({
		name: 'adjust',
		description: 'Adjust amount.',
		input: Type.Object({ amount: Type.Number(), count: Type.Optional(Type.Integer()) }),
		execute: (value) => Result.ok(value),
	})
	const router = createArgvRouter()
	using _command = router.bind(command)
	expect(() => router.resolve('adjust --amount=""')).toThrow(
		expect.objectContaining({
			details: expect.objectContaining({ reason: 'invalid_number' }),
		}),
	)
	expect(() => router.resolve('adjust --count="   "')).toThrow(
		expect.objectContaining({
			details: expect.objectContaining({ reason: 'invalid_integer' }),
		}),
	)
	for (const next of ['--count', '---foo']) {
		expect(() => router.resolve('adjust --amount ' + next)).toThrow(
			expect.objectContaining({
				details: expect.objectContaining({ reason: 'missing_value' }),
			}),
		)
	}
	expect(router.resolve('adjust --amount -5')?.candidate).toEqual({ amount: -5 })
})

it('resolves imported object fields, scalar literals without type and a leading underscore option', () => {
	const input = Type.Module({
		City: Type.Unknown({ enum: ['west', 'east'], default: 'west' }),
		Text: Type.Unknown({ const: 'literal' }),
		Input: Type.Object({ _id: Type.Ref('City'), text: Type.Ref('Text') }),
	}).Import('Input')
	const command = defineCommand({
		name: 'write',
		description: 'Write a literal.',
		input,
		execute: (value) => Result.ok(value),
	})
	const router = createArgvRouter()
	using _command = router.bind(command, {
		cli: { tail: { key: 'text', mode: 'text' } as never },
	})
	expect(router.list()[0]?.parameters[0]).toMatchObject({
		name: 'id',
		type: 'string',
		choices: ['west', 'east'],
		defaultValue: 'west',
	})
	expect(router.resolve('write --id=east literal')?.candidate).toEqual({
		_id: 'east',
		text: 'literal',
	})
})
