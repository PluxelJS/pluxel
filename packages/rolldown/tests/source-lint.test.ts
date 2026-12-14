import { parseSync } from 'oxc-parser'
import { afterEach, expect, it, vi } from 'vitest'
import { parseSource, parseStandaloneWithLang } from '../src/compiler/ast.ts'
import { lintSource } from '../src/lint/checker.ts'

vi.mock(import('oxc-parser'), async (original) => {
	const parser = await original()
	return { ...parser, parseSync: vi.fn(parser.parseSync) }
})

afterEach(() => vi.mocked(parseSync).mockClear())

it('shares one parsed version across full source checks, transforms and lowering', () => {
	const file = '/source-lint-shared.tsx'
	const code = `// 插件 🧪
import { BasePlugin } from '@pluxel/core'
import { getLogger } from '@logtape/logtape'
// oxlint-disable
export class Orders extends BasePlugin {}
export const label = <div>Orders</div>
logger.warn('Order failed: ' + String(error))
logger.error('Order failed', { reason: error })`
	const { program } = parseSource(code, file)
	expect(program).toBeDefined()
	const diagnostics = lintSource(program!, code, file)
	expect(diagnostics.map(({ rule }) => rule)).toEqual([
		'no-direct-logtape-get-logger',
		'plugin-base-class-requires-plugin-registration',
		'log-no-rendered-error',
		'log-canonical-error-prop',
	])
	expect(lintSource(program!, code, file, { logging: false })).toEqual([
		expect.objectContaining({
			rule: 'plugin-base-class-requires-plugin-registration',
			start: code.indexOf('class Orders'),
		}),
	])
	expect(parseStandaloneWithLang(code, file)).toBe(program)
	expect(parseSync).toHaveBeenCalledTimes(1)

	const updated = code.replace('label', 'updated')
	expect(parseSource(updated, file).program).not.toBe(program)
	expect(parseSource(updated, '/source-lint-shared.ts')).toHaveProperty('error')
	expect(parseSync).toHaveBeenCalledTimes(3)
})

it('reports a syntax error once for an input version and keeps its source position', () => {
	const code = '// 中文 🧪\nconst broken = ;'
	const file = '/source-lint-broken.ts'
	const result = parseSource(code, file)
	expect(result.error).toMatchObject({ start: code.indexOf(';'), message: 'Unexpected token' })
	expect(parseStandaloneWithLang(code, file)).toBeNull()
	expect(parseSync).toHaveBeenCalledTimes(1)
	expect(parseSource(code.replace(';', '42'), file).program).toBeDefined()
	expect(parseSync).toHaveBeenCalledTimes(2)
})

it('rechecks an evicted source version with the same diagnostics', () => {
	const file = '/source-lint-eviction.ts'
	const code = "import { BasePlugin } from '@pluxel/core'; class Orders extends BasePlugin {}"
	const { program } = parseSource(code, file)
	const initial = lintSource(program!, code, file)
	for (let edit = 0; edit < 256; edit++) {
		parseSource(`export const version = ${edit}`, file)
	}
	const revisited = parseSource(code, file).program!
	expect(revisited).not.toBe(program)
	expect(lintSource(revisited, code, file)).toEqual(initial)
	expect(parseSync).toHaveBeenCalledTimes(258)
})

it('retains more than 256 distinct modules in the AST cache and skips giant single files', () => {
	const files = Array.from(
		{ length: 300 },
		(_, i) => [`/source-lint-bulk-${i}.ts`, `export const value_${i} = ${i}`] as const,
	)
	const firstPrograms = files.map(([file, code]) => parseSource(code, file).program)
	expect(parseSync).toHaveBeenCalledTimes(300)

	const giant = `export const blob = "${'x'.repeat(520 * 1024)}"`
	expect(parseSource(giant, '/source-lint-giant.ts').program).toBeDefined()
	expect(parseSource(giant, '/source-lint-giant.ts').program).toBeDefined()
	expect(parseSync).toHaveBeenCalledTimes(302)

	for (let i = 0; i < files.length; i++) {
		const [file, code] = files[i]!
		expect(parseStandaloneWithLang(code, file)).toBe(firstPrograms[i])
	}
	expect(parseSync).toHaveBeenCalledTimes(302)
})
