import {
	assertConfigSecretPlacement,
	configSecretKey,
	configSecretPath,
	visitConfigSecrets,
} from '@pluxel/core/internal'
import { secret, type ConfigInputPatch, type SecretInput, type ValibotSchemaV1 } from '@pluxel/core'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { expect, expectTypeOf, it } from 'vitest'
import * as v from 'valibot'

it('brands only the input and preserves validation, pipes, and atomic record paths', () => {
	const token = v.pipe(secret(v.pipe(v.string(), v.minLength(2))), v.description('Token'))
	const schema = v.object({
		bots: v.record(v.string(), v.object({ token: v.optional(token) })),
		atomic: secret(v.object({ id: v.string(), key: v.string() })),
	})
	expectTypeOf<v.InferInput<typeof token>>().toEqualTypeOf<SecretInput<string>>()
	expectTypeOf<v.InferOutput<typeof token>>().toEqualTypeOf<string>()
	expectTypeOf<ConfigInputPatch<v.InferInput<typeof schema>>>().toEqualTypeOf<{
		readonly bots?: { readonly [key: string]: { readonly token?: string } }
		readonly atomic?: { id: string; key: string }
	}>()
	expect(assertConfigSecretPlacement(schema)).toBe(true)
	const input = { bots: { 'ops/~eu': { token: 'value' } }, atomic: { id: 'value', key: 'value' } }
	expect(v.parse(schema, input)).toEqual(input)
	expect(v.safeParse(schema, { ...input, bots: { a: { token: 'x' } } }).success).toBe(false)
	const paths: string[] = []
	visitConfigSecrets(schema, input, ({ path }) => paths.push(configSecretKey(path)))
	expect(paths).toEqual(['/bots/ops~1~0eu/token', '/atomic'])
	expect(configSecretPath(paths[0]!)).toEqual(['bots', 'ops/~eu', 'token'])
})

it('rejects root, nested, positional, and defaulted credentials', () => {
	const value = secret(v.string())
	for (const schema of [
		value,
		v.object({ items: v.array(v.object({ value })) }),
		v.object({ items: v.tuple([v.optional(value)]) }),
		v.object({ value: v.optional(value, 'literal' as SecretInput<string>) }),
		v.object({ value: v.fallback(value, 'literal') }),
		v.object({
			values: v.optional(v.record(v.string(), value), { id: 'literal' as SecretInput<string> }),
		}),
	]) {
		expect(() => assertConfigSecretPlacement(schema)).toThrow(/secret\(\)/)
	}
	expect(() => secret(value as unknown as ValibotSchemaV1)).toThrow('contain another')
	expect(() => secret(v.object({ value }) as unknown as ValibotSchemaV1)).toThrow('contain another')
	expect(() => secret(v.optional(v.string(), 'literal') as unknown as ValibotSchemaV1)).toThrow(
		'non-undefined default',
	)
	expect(() =>
		secret(
			v.pipe(
				v.optional(v.string(), 'literal'),
				v.description('Token'),
			) as unknown as ValibotSchemaV1,
		),
	).toThrow('non-undefined default')
	const foreignSchema: StandardSchemaV1<string, string> = {
		'~standard': {
			version: 1,
			vendor: 'foreign',
			validate: (input: unknown) => ({ value: String(input) }),
		},
	}
	expect(() => secret(foreignSchema as unknown as ValibotSchemaV1)).toThrow(
		'secret() requires a Valibot schema',
	)
	expect(
		assertConfigSecretPlacement(
			v.object({
				values: v.optional(v.record(v.string(), v.object({ value: v.optional(value) })), {}),
			}),
		),
	).toBe(true)
})
