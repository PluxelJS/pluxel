import { parseSync } from 'oxc-parser'
import { afterEach, expect, it, vi } from 'vitest'
import { parseSource, parseStandaloneWithLang } from '../src/rolldown/plugins/pluginUtils.ts'
import { checkAuthoring } from '../src/workspace/oxlint/authoring.ts'

vi.mock(import('oxc-parser'), async (original) => {
	const parser = await original()
	return { ...parser, parseSync: vi.fn(parser.parseSync) }
})

afterEach(() => vi.mocked(parseSync).mockClear())

it('shares one parsed version across full authoring checks, transforms and lowering', () => {
	const file = '/authoring-shared.tsx'
	const code = `// 插件 🧪
import { BasePlugin } from '@pluxel/core'
export class Orders extends BasePlugin {}
export const label = <div>Orders</div>`
	const { program } = parseSource(code, file)
	expect(program).toBeDefined()
	const diagnostics = checkAuthoring(program!, code, file, 'all')
	expect(diagnostics).toEqual([
		expect.objectContaining({
			rule: 'plugin-base-class-requires-plugin-registration',
			start: code.indexOf('class Orders'),
		}),
	])
	expect(checkAuthoring(program!, code, file, 'correctness')).toEqual(diagnostics)
	expect(parseStandaloneWithLang(code, file)).toBe(program)
	expect(parseSync).toHaveBeenCalledTimes(1)

	const updated = code.replace('label', 'updated')
	expect(parseSource(updated, file).program).not.toBe(program)
	expect(parseSource(updated, '/authoring-shared.ts')).toHaveProperty('error')
	expect(parseSync).toHaveBeenCalledTimes(3)
})

it('reports a syntax error once for an input version and keeps its source position', () => {
	const code = '// 中文 🧪\nconst broken = ;'
	const file = '/authoring-broken.ts'
	const result = parseSource(code, file)
	expect(result.error).toMatchObject({ start: code.indexOf(';'), message: 'Unexpected token' })
	expect(parseStandaloneWithLang(code, file)).toBeNull()
	expect(parseSync).toHaveBeenCalledTimes(1)
	expect(parseSource(code.replace(';', '42'), file).program).toBeDefined()
	expect(parseSync).toHaveBeenCalledTimes(2)
})

it('rechecks an evicted source version with the same diagnostics', () => {
	const file = '/authoring-eviction.ts'
	const code = "import { BasePlugin } from '@pluxel/core'; class Orders extends BasePlugin {}"
	const { program } = parseSource(code, file)
	const initial = checkAuthoring(program!, code, file, 'all')
	for (let edit = 0; edit < 256; edit++) {
		parseSource(`export const version = ${edit}`, file)
	}
	const revisited = parseSource(code, file).program!
	expect(revisited).not.toBe(program)
	expect(checkAuthoring(revisited, code, file, 'all')).toEqual(initial)
	expect(parseSync).toHaveBeenCalledTimes(258)
})
