import { parseSync, visitorKeys } from 'oxc-parser'
import { afterEach, expect, it, vi } from 'vitest'
import {
	type EstreeNode,
	parseModule,
	parseSource,
	parseStandaloneWithLang,
} from '../src/compiler/ast.ts'
import { readModuleImports } from '../src/compiler/imports.ts'
import { lintRules, mayTriggerSourceLint } from '../src/lint/rule-set.ts'
import { sourceLintPlugin } from '../src/compiler/source-lint.ts'
import { fixSource } from '../src/lint/fixer.ts'
import { pluxelRules } from '../src/lint/oxlint-plugin.ts'
import { lintSource } from '../src/lint/checker.ts'
import { pluxelRuleNames } from '../src/lint/lint-groups.ts'

vi.mock(import('oxc-parser'), async (original) => {
	const parser = await original()
	return { ...parser, parseSync: vi.fn(parser.parseSync) }
})

afterEach(() => vi.mocked(parseSync).mockClear())

it('scans an uncached static dependency without materializing its AST', () => {
	const file = '/node_modules/example/index.js'
	const code = "export { value } from './value.js'"
	const parsed = parseModule(code, file)
	using program = vi.spyOn(parsed, 'program', 'get')
	vi.mocked(parseSync).mockReturnValueOnce(parsed)
	expect(readModuleImports(code, file)?.imports).toMatchObject([
		{ specifier: './value.js', kind: 'static', typeOnly: false },
	])
	expect(parseSync).toHaveBeenCalledTimes(2)
	expect(program).not.toHaveBeenCalled()
})

it('reuses source parses for import scans without adding scan-only revisions to the cache', () => {
	const file = '/import-scan.ts'
	const code = "import { value } from './one'"
	const { program } = parseSource(code, file)
	const scan = parseModule(code, file)
	expect(scan.module.staticImports[0]?.moduleRequest.value).toBe('./one')
	expect(scan.program).toBe(program)
	expect(parseSync).toHaveBeenCalledTimes(1)

	const edited = code.replace('one', 'two')
	expect(parseModule(edited, file).module.staticImports[0]?.moduleRequest.value).toBe('./two')
	expect(parseModule('export const =', file).errors).not.toHaveLength(0)
	expect(parseModule(code, file).program).toBe(program)
	expect(parseSync).toHaveBeenCalledTimes(3)

	expect(parseSource(code, file, { cache: false }).program).not.toBe(program)
	expect(parseSource(code, file).program).toBe(program)
	expect(parseSync).toHaveBeenCalledTimes(4)
})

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
		'log-no-direct-get-logger',
		'plugin-declaration',
		'log-no-rendered-error',
		'log-canonical-error-prop',
	])
	expect(lintSource(program!, code, file, { logging: false })).toEqual([
		expect.objectContaining({
			rule: 'plugin-declaration',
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
	expect(parseModule(code, file).errors[0]?.message).toBe(result.error?.message)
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

it('skips parsing plain utility modules while preserving all source lint triggers and escapes', () => {
	const plugin = sourceLintPlugin()
	const handler =
		typeof plugin.transform === 'function' ? plugin.transform : plugin.transform!.handler
	const errors: string[] = []
	const context = {
		error(message: string) {
			errors.push(message)
		},
	}

	const plain =
		'export type User = { id: string; name: string }\nexport const add = (a: number, b: number) => a + b\n'
	expect(mayTriggerSourceLint(plain)).toBe(false)
	Reflect.apply(handler, context, [plain, '/plain-util.ts'])
	expect(parseSync).not.toHaveBeenCalled()
	expect(errors).toEqual([])

	// Escaped identifier / string syntax must never bypass the prefilter.
	expect(mayTriggerSourceLint('class A { x = \\u0074his.$use.config(schema) }')).toBe(true)
	expect(mayTriggerSourceLint("import { BasePlugin } from '@pluxel/\\core'")).toBe(true)
	expect(mayTriggerSourceLint('class A { x = this.$use.part(Part) }')).toBe(true)
	expect(mayTriggerSourceLint('static readonly $spec = {}')).toBe(true)
	expect(mayTriggerSourceLint('static readonly forkable = true')).toBe(true)
	expect(mayTriggerSourceLint('const target = import.meta.pluxel?.target')).toBe(true)
	expect(
		mayTriggerSourceLint(
			"import { defineHostApplication } from '@pluxel/host'; export default defineHostApplication(() => ({ externalPlugins: [] }))",
		),
	).toBe(true)
	expect(
		mayTriggerSourceLint(
			"import { defineHostApplication } from '@pluxel/host'; export default defineHostApplication(() => ({ plugins: [] }))",
		),
	).toBe(true)
	expect(mayTriggerSourceLint('dialog.error(err)')).toBe(false)
	expect(mayTriggerSourceLint('catalog.warn(err)')).toBe(false)
	expect(mayTriggerSourceLint('logger.error(err)')).toBe(true)
	expect(mayTriggerSourceLint('logger.error(err)', { logging: false })).toBe(false)
	expect(mayTriggerSourceLint('cacheDebug.warn(err)')).toBe(true)
	expect(mayTriggerSourceLint('cacheDebug.warn(err)', { logging: false })).toBe(false)

	Reflect.apply(handler, context, [
		"import { getLogger } from '@logtape/logtape'\nexport const x = getLogger(['a'])\n",
		'/logger-violation.ts',
	])
	expect(parseSync).toHaveBeenCalledTimes(1)
	expect(errors).toEqual([expect.stringContaining('[pluxel/log-no-direct-get-logger]')])

	// Keep the declarative rule inventory synchronized whenever source lint rules change.
	expect([...pluxelRuleNames].sort()).toEqual([
		'app-assembly-contract',
		'app-external-plugins',
		'log-canonical-error-prop',
		'log-no-direct-get-logger',
		'log-no-rendered-error',
		'plugin-caller-view',
		'plugin-config-usage',
		'plugin-declaration',
		'plugin-di-contract',
		'plugin-init-contract',
		'plugin-no-process-exit',
		'plugin-ref-contract',
		'plugin-runtime-meta',
		'plugin-spec-sync',
		'plugin-use-contract',
	])
})

it('keeps syntax checks on the fast path without materializing a clean Program', () => {
	const filename = '/syntax-only.ts'
	const code = 'export const answer = 42'
	const parsed = parseModule(code, filename)
	using program = vi.spyOn(parsed, 'program', 'get')
	vi.mocked(parseSync).mockReturnValueOnce(parsed)
	expect(fixSource(code, filename).converged).toBe(true)
	expect(program).not.toHaveBeenCalled()
	expect(fixSource('export const broken = ;', filename).parsed.error).toBeDefined()
})

it('dispatches only enabled Oxlint rules and shares their traversal', () => {
	const filename = '/oxlint.ts'
	const text = `import { BasePlugin } from '@pluxel/core'
	class Orders extends BasePlugin {}
	getlogger().error(err)`
	const { program } = parseSource(text, filename)
	using disabled = vi.spyOn(lintRules['log-no-rendered-error'], 'create')
	using enabled = vi.spyOn(lintRules['plugin-declaration'], 'create')
	const report = vi.fn()
	const visitors = (['plugin-declaration', 'plugin-use-contract'] as const).map((name) =>
		pluxelRules[name].create({ filename, sourceCode: { text, visitorKeys }, report }),
	)
	for (const visitor of visitors) visitor.Program!(program as unknown as EstreeNode)
	for (const visitor of visitors) visitor['Program:exit']!(program as unknown as EstreeNode)
	expect(disabled).not.toHaveBeenCalled()
	expect(enabled).toHaveBeenCalledOnce()
	expect(report).toHaveBeenCalledOnce()
})

it.each(['getlogger()', 'getLoggerForOrders()'])(
	'retains the logger pattern %s in candidate selection',
	(receiver) => {
		const code = `${receiver}.error(err)`
		expect(mayTriggerSourceLint(code)).toBe(true)
		const file = '/logger-candidate.ts'
		expect(lintSource(parseSource(code, file).program!, code, file)).toMatchObject([
			{ rule: 'log-no-rendered-error' },
		])
	},
)
