import { describe, expect, it } from 'vitest'
import { ArgumentSyntaxError, compileCommandInput, snapshotCommandInput } from '../src/index'
import { ArgvRoutes } from '../src/argv'
import { Type } from '../src/typebox'

describe('deferred argv execution', () => {
	const greet = compileCommandInput({
		name: 'greet',
		description: 'Greet a user',
		input: Type.Object({
			person: Type.String(),
			count: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, default: 1 })),
		}),
		cli: { positionals: ['person'] },
	})
	it('matches without parsing even with overlapping routes and broken child lookahead', () => {
		const routes = new ArgvRoutes<number>()
		const parent = routes.bind(greet.descriptor, 0)
		const other = new ArgvRoutes<string>()
		expect(other.bind(greet.descriptor, 'second').descriptor).toBe(parent.descriptor)
		expect(other.match("greet 'a b'c")?.parse()).toEqual({ person: 'a bc' })
		expect(other.match('greet a\\ b')?.parse()).toEqual({ person: 'a b' })
		const child = routes.bind(greet.descriptor, 1, { routes: ['greet group', 'team'] })
		expect(parent.descriptor.parameters.find((p) => p.key === 'count')).toMatchObject({
			minimum: 0,
			maximum: 5,
		})
		expect(routes.lookup('GREET')).toBe(0)
		expect(routes.match('Greet group --unknown')?.target).toBe(1)
		const hit = routes.match('GREET "oops')!
		expect(hit.target).toBe(0)
		expect(hit.parse).toThrow(ArgumentSyntaxError)
		expect(hit.parse).toThrow(ArgumentSyntaxError)
		child.dispose()
		expect(routes.lookup('team')).toBeUndefined()
		expect(routes.match('greet group')?.parse()).toEqual({ person: 'group' })
		expect(routes.list()).toEqual([parent.descriptor])
	})
	it('captures literal ranges and preserves the raw tail without rewriting command text', () => {
		const routes = new ArgvRoutes<string>()
		routes.bind(greet.descriptor, 'target')
		const name = '@A " B\\ 🙂'
		const input = 'greet ' + name + ' --count 2'
		const span = { start: 6, end: 6 + name.length }
		const hit = routes.match(input, [span])!
		span.end = 1000
		expect(hit.raw).toBe(input)
		hit.parse().person = 'changed'
		expect(hit.parse()).toEqual({ person: name, count: 2 })
		routes.bind(greet.descriptor, 'tail', {
			routes: ['quote'],
			cli: { tail: { key: 'person', mode: 'text' } },
		})
		const raw = 'quote ' + name + '  end'
		expect(routes.match(raw, [{ start: 6, end: 6 + name.length }])?.parse()).toEqual({
			person: raw.slice(6),
		})
		expect(() => routes.match(input, [span])).toThrow(ArgumentSyntaxError)
		expect(() =>
			routes.match(input, [
				{ start: 6, end: 8 },
				{ start: 7, end: 9 },
			]),
		).toThrow(ArgumentSyntaxError)
	})
	it('takes immutable queue snapshots without invoking accessors or coercing JSON', () => {
		const input = { items: [{ n: 1 }] }
		const snapshot = snapshotCommandInput(input).unwrap()
		input.items[0]!.n = 2
		expect(snapshot).toEqual({ items: [{ n: 1 }] })
		expect(Object.isFrozen(snapshot)).toBe(true)
		let reads = 0
		expect(
			snapshotCommandInput({
				get field() {
					return ++reads
				},
			}).isErr(),
		).toBe(true)
		expect(reads).toBe(0)
		expect(snapshotCommandInput({ value: undefined }).isErr()).toBe(true)
	})
	it('honors nested defaults and detaches caller-owned values on both paths', () => {
		const withDefaults = compileCommandInput({
			name: 'nested',
			description: 'Read defaults',
			input: Type.Object({
				items: Type.Array(Type.Object({ count: Type.Optional(Type.Number({ default: 3 })) })),
			}),
		})
		const original = { items: [{}] }
		expect(withDefaults.decode(original).unwrap()).toEqual({ items: [{ count: 3 }] })
		expect(original).toEqual({ items: [{}] })
		const plain = compileCommandInput({
			name: 'plain',
			description: 'Copy input',
			input: Type.Object({ items: Type.Array(Type.Number()) }),
		})
		const input = { items: [1] }
		plain.decode(input).unwrap().items.push(2)
		expect(input.items).toEqual([1])
		expect(plain.decode({ items: [undefined] }).isErr()).toBe(true)
	})
	it('uses the same strict validation, defaults and transforms as standalone execution', () => {
		let runs = 0
		const compiled = compileCommandInput({
			name: 'test',
			description: 'Decode',
			input: Type.Object({
				n: Type.Transform(Type.String())
					.Decode((value) => {
						runs++
						if (!value) throw new Error('empty')
						return Number(value)
					})
					.Encode(String),
			}),
		})
		expect(compiled.decode({ n: '3', extra: true }).isErr()).toBe(true)
		expect(compiled.decode({ n: '3' }).unwrap()).toEqual({ n: 3 })
		expect(runs).toBe(1)
		expect(compiled.decode({ n: '' })).toMatchObject({
			error: { issues: [{ code: 'codec_decode' }] },
		})
		expect(greet.decode({ person: 'test' }).unwrap()).toEqual({ person: 'test', count: 1 })
	})
})
