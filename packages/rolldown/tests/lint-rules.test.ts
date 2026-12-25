import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, expect, it } from 'vitest'
import { parseSync, visitorKeys } from 'oxc-parser'
import type { EstreeNode } from '../src/compiler/ast.ts'
import { analyzeConfigDeclarations } from '../src/compiler/config-declarations.ts'
import { indexModule } from '../src/compiler/plugin-ast.ts'
import {
	lintSource,
	runSourceRules,
	collectLintFindings,
	formatLintDiagnostic,
} from '../src/lint/checker.ts'
import { fixSource } from '../src/lint/fixer.ts'
import { pluxelRules } from '../src/lint/oxlint-plugin.ts'
import { resolveLintGroups } from '../src/lint/manifest.ts'
import { pluxelRuleNames, type PluxelRuleName } from '../src/lint/lint-groups.ts'
import { mayTriggerSourceLint, pluxelRulePolicy } from '../src/lint/rule-set.ts'
import { checkCrossFilePartSpec } from '../src/lint/rules/plugin-spec-sync.ts'
import type { OxRule } from '../src/lint/types.ts'

RuleTester.describe = describe
RuleTester.it = it

it('advertises the remediation supported by every registered source rule', () => {
	const rules = Object.values(pluxelRulePolicy)
	expect(rules).toHaveLength(15)
	expect(
		rules.filter(({ category, mandatory }) => category === 'correctness' && mandatory),
	).toHaveLength(12)
	expect(
		rules.filter(({ category, mandatory }) => category === 'logging' && !mandatory),
	).toHaveLength(3)
	const advertised = Object.fromEntries(
		Object.entries(pluxelRulePolicy).map(([name, rule]) => [name, rule.remediation]),
	)
	const implemented = Object.fromEntries(
		Object.entries(pluxelRules).map(([name, { meta }]) => [
			name,
			meta?.fixable ? 'fix' : meta?.hasSuggestions ? 'suggestion' : 'diagnostic',
		]),
	)
	expect(advertised).toEqual(implemented)
})

it('merges explicit lint options over validated package declarations', () => {
	const manifest = { pluxel: { lint: { logging: false } } }
	expect(resolveLintGroups({ manifest, lint: {} })).toEqual({ logging: false })
	expect(resolveLintGroups({ manifest, lint: { logging: true } })).toEqual({ logging: true })
	expect(() => resolveLintGroups({ lint: { correctness: false } })).toThrow(
		'lint.correctness is mandatory',
	)
	expect(() => resolveLintGroups({ lint: { typo: false } })).toThrow('unknown lint group "typo"')
	expect(() => resolveLintGroups({ lint: { logging: 'false' } })).toThrow(
		'lint.logging must be a boolean',
	)
	expect(() =>
		resolveLintGroups({
			manifest: { pluxel: { lint: { correctness: true } } },
			packageJsonPath: '/fixture/package.json',
			lint: { logging: true },
		}),
	).toThrow(/\/fixture\/package\.json\npluxel\.lint\.correctness is mandatory/)
})

type TestedRule = Parameters<RuleTester['run']>[1]
type TestedCases = Parameters<RuleTester['run']>[2]

const tester = new RuleTester({
	languageOptions: {
		sourceType: 'module',
		parserOptions: { lang: 'ts' },
	},
})

function runRule(name: PluxelRuleName, implementation: OxRule, tests: TestedCases) {
	tester.run(name, implementation as unknown as TestedRule, tests)
	it(`${name} shares acceptance, rejection, and native fixes with source checks`, () => {
		function rejects(code: string, filename = 'test.ts') {
			const { program, errors } = parseSync(filename, code, { lang: 'ts', sourceType: 'module' })
			expect(errors).toEqual([])
			const ast = program as unknown as EstreeNode
			const all = runSourceRules(ast, code, filename, visitorKeys, pluxelRuleNames)
			const selected = mayTriggerSourceLint(code)
				? collectLintFindings(ast, code, filename, visitorKeys)
				: []
			expect(selected).toEqual(all)
			return lintSource(program, code, filename).some(({ rule }) => rule === name)
		}
		for (const input of tests.valid ?? []) {
			const { code, filename } = typeof input === 'string' ? { code: input } : input
			expect({ code, rejected: rejects(code, filename) }).toEqual({ code, rejected: false })
		}
		for (const { code, filename } of tests.invalid ?? []) {
			expect({ code, rejected: rejects(code, filename) }).toEqual({ code, rejected: true })
		}
		const fixableCases = (tests.invalid ?? []).filter(
			(item): item is typeof item & { output: string } => typeof item.output === 'string',
		)
		for (const { code, filename, output } of fixableCases) {
			expect({ code: output, rejected: rejects(output, filename) }).toEqual({
				code: output,
				rejected: false,
			})
			const repaired = fixSource(code, filename ?? 'test.ts')
			expect(repaired.converged).toBe(true)
			expect(repaired.diagnostics.some(({ rule }) => rule === name)).toBe(false)
		}
	})
}

// ============================================================================
// 1. Logging group (3 rules)
// ============================================================================

runRule('log-no-rendered-error', pluxelRules['log-no-rendered-error'], {
	valid: [
		{ code: "logger.error('failed', { error })" },
		{ code: "logger.error('failed', { code: error.code, error })" },
		{ code: "logger.error('failed', { error: error.cause })" },
		{ code: 'logger.error((l) => l`failed ${label}`)' },
		{ code: "logger.with({ error }).error('failed')" },
		// Non-logger words containing `log` as a substring must never false-positive.
		{ code: "dialog.error('failed: {error}', { error })" },
		{ code: 'catalog.warn(`failed ${error}`)' },
		{ code: "blog.error('failed: ' + String(error))" },
		{ code: 'analog.fatal`failed ${error}`' },
	],
	invalid: [
		{
			code: "logger.error('failed: {error}', { error })",
			errors: [{ messageId: 'placeholder' }],
		},
		{
			code: 'logger.warn(`failed ${error}`)',
			errors: [{ messageId: 'rendered' }],
		},
		{
			code: "cacheDebug.error('failed: ' + String(error))",
			errors: [{ messageId: 'rendered' }],
		},
		{
			code: 'jobLog.fatal`failed ${error}`',
			errors: [{ messageId: 'rendered' }],
		},
	],
})

runRule('log-canonical-error-prop', pluxelRules['log-canonical-error-prop'], {
	valid: [
		{ code: "logger.error('failed', { error })" },
		{ code: "logger.error('failed', { code: error.code, error })" },
		{ code: "logger.error('failed', { error: error.cause })" },
		{ code: 'logger.warn({ err })' },
		{ code: "logger.with({ error }).error('failed')" },
		{ code: "logger.error('failed', () => ({ error, debug: details() }))" },
		// Non-logger receivers must not false-positive.
		{ code: "dialog.error('failed', { reason: error })" },
		{ code: "catalog.warn('failed', { cause: err })" },
	],
	invalid: [
		{
			code: "logger.error('failed', { reason: error })",
			output: "logger.error('failed', { error: error })",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{
							messageId: 'renameToError',
							output: "logger.error('failed', { error: error })",
						},
					],
				},
			],
		},
		{
			code: "logger.warn('failed', { cause: err })",
			output: "logger.warn('failed', { err: err })",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{
							messageId: 'renameToErr',
							output: "logger.warn('failed', { err: err })",
						},
					],
				},
			],
		},
		{
			code: "logger.error('failed', { error, err })",
			errors: [{ messageId: 'duplicate' }],
		},
		{
			code: "logger.error('failed', { error: String(error) })",
			errors: [{ messageId: 'raw' }],
		},
		{
			code: "logger.error('failed', { error: error.message })",
			errors: [{ messageId: 'raw' }],
		},
		{
			code: "logger.with({ reason: error }).error('failed')",
			output: "logger.with({ error: error }).error('failed')",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{
							messageId: 'renameToError',
							output: "logger.with({ error: error }).error('failed')",
						},
					],
				},
			],
		},
	],
})

runRule('log-no-direct-get-logger', pluxelRules['log-no-direct-get-logger'], {
	valid: [
		{ code: "import { lazy } from '@logtape/logtape'" },
		{ code: "import type { Logger } from '@logtape/logtape'" },
		{
			code: "import { getLogger } from '@logtape/logtape'; const logger = getLogger(['core'])",
			filename: '/repo/packages/core/src/logging/index.ts',
		},
		{
			code: "import * as logtape from '@logtape/logtape'; function f(logtape: any) { return logtape.getLogger() }",
		},
	],
	invalid: [
		{
			code: "import { getLogger } from '@logtape/logtape'",
			errors: [{ messageId: 'direct' }],
		},
		{
			code: "import * as logtape from '@logtape/logtape'; logtape.getLogger(['app'])",
			errors: [{ messageId: 'direct' }],
		},
	],
})

// ============================================================================
// 2. Plugin declaration, $use, CallerView, process.exit (4 rules)
// ============================================================================

runRule('plugin-declaration', pluxelRules['plugin-declaration'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin({ displayName: 'Orders', category: 'Commerce', startTimeoutMs: 5000 })
				export class OrdersPlugin extends BasePlugin {
					static readonly forkable = true
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				export abstract class Cache extends BasePlugin {}
				@Plugin({ provides: Cache })
				export class MemoryCache extends Cache {}
			`,
		},
		{
			code: `
				import { PluginPart } from '@pluxel/core'
				export class CachePart extends PluginPart {}
			`,
		},
		{
			// Unrelated class may freely have a `forkable` property.
			code: `export class Box { static forkable = false }`,
		},
	],
	invalid: [
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'
abstract class Root extends BasePlugin {}
abstract class Token extends Root {}
export class Example extends Token {}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'
abstract class Root extends BasePlugin {}
abstract class Token extends Root {}
@Plugin({ provides: Token })
export class Example extends Token {}`,
			errors: [{ messageId: 'missingMarker' }],
		},
		{
			code: `import { BasePlugin } from '@pluxel/core'\nexport class Orders extends BasePlugin {}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class Orders extends BasePlugin {}`,
			errors: [{ messageId: 'missingMarker' }],
		},
		{
			// Concrete subclass of same-file abstract token receives @Plugin({ provides: Token }) autofix.
			code: `import { BasePlugin } from '@pluxel/core'\nexport abstract class Cache extends BasePlugin {}\nexport class MemoryCache extends Cache {}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'\nexport abstract class Cache extends BasePlugin {}\n@Plugin({ provides: Cache })\nexport class MemoryCache extends Cache {}`,
			errors: [{ messageId: 'missingMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport abstract class Token extends BasePlugin {}`,
			errors: [{ messageId: 'abstractMarked' }],
		},
		{
			code: `import { PluginPart } from '@pluxel/core'\nexport abstract class BasePart extends PluginPart {}`,
			errors: [{ messageId: 'abstractPart' }],
		},
		{
			code: `import { Plugin, PluginPart } from '@pluxel/core'\n@Plugin()\nexport class BadPart extends PluginPart {}`,
			errors: [{ messageId: 'markedPart' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\nexport abstract class Cache extends BasePlugin {}\n@Plugin(Cache)\nexport class MemoryCache extends Cache {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ displayName: '   ' })\nexport class BadName extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ category: '   ' })\nexport class BadCategoryEmpty extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ category: ' Channels ' })\nexport class BadCategoryTrim extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ category: '${'a'.repeat(65)}' })\nexport class BadCategoryLength extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ category: 'line1\\nline2' })\nexport class BadCategoryControl extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\nconst cat = 'Channels'\n@Plugin({ category: cat })\nexport class BadCategoryDynamic extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ startTimeoutMs: 0 })\nexport class BadTimeout extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ unknownOpt: true })\nexport class BadOpt extends BasePlugin {}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			// Legacy @Plugin({ forkable: true }) autofixes to static readonly forkable = true.
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ forkable: true })\nexport class Invoice extends BasePlugin {\n\tping() {}\n}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class Invoice extends BasePlugin {\n\tstatic readonly forkable = true\n\tping() {}\n}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ displayName: 'Invoice', forkable: true })\nexport class Invoice extends BasePlugin {\n\tping() {}\n}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin({ displayName: 'Invoice' })\nexport class Invoice extends BasePlugin {\n\tstatic readonly forkable = true\n\tping() {}\n}`,
			errors: [{ messageId: 'invalidMarker' }],
		},
		{
			// Missing `readonly` on `static forkable = true` autofixes.
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class Invoice extends BasePlugin {\n\tstatic forkable = true\n}`,
			output: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class Invoice extends BasePlugin {\n\tstatic readonly forkable = true\n}`,
			errors: [{ messageId: 'invalidForkable' }],
		},
		{
			code: `import { BasePlugin, Plugin } from '@pluxel/core'\n@Plugin()\nexport class BadForkable extends BasePlugin {\n\tstatic readonly forkable = false\n}`,
			errors: [{ messageId: 'invalidForkable' }],
		},
		{
			code: `import { PluginPart } from '@pluxel/core'\nexport class BadPart extends PluginPart {\n\tstatic readonly forkable = true\n}`,
			errors: [{ messageId: 'invalidForkable' }],
		},
		{
			code: `import { BasePlugin } from '@pluxel/core'\nexport abstract class Token extends BasePlugin {\n\tstatic readonly forkable = true\n}`,
			errors: [{ messageId: 'invalidForkable' }],
		},
	],
})

runRule('plugin-use-contract', pluxelRules['plugin-use-contract'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				import * as v from 'valibot'
				const S = v.object({ enabled: v.boolean() })
				class CachePart extends PluginPart {
					private readonly config = this.$use.config(S)
				}
				@Plugin()
				export class Orders extends BasePlugin {
					declare static readonly $spec: { readonly config: typeof S; readonly parts: { readonly cache: typeof CachePart } }
					private readonly config = this.$use.config(S)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class A extends BasePlugin {
					init() { return this.$use.config(schema) }
				}
			`,
			errors: [{ messageId: 'configIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class A extends BasePlugin {
					#config = this.$use.config(schema)
				}
			`,
			errors: [{ messageId: 'configIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				const Bad = v.string()
				@Plugin()
				class A extends BasePlugin {
					config = this.$use.config(Bad)
				}
			`,
			errors: [{ messageId: 'configIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class A extends BasePlugin {
					a = this.$use.config(s1)
					b = this.$use.config(s2)
				}
			`,
			errors: [{ messageId: 'configIssue' }, { messageId: 'configIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { RemotePart } from './part'
				@Plugin()
				class A extends BasePlugin {
					part = this.$use.part(RemotePart)
				}
			`,
			errors: [{ messageId: 'partIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class PartA extends PluginPart { b = this.$use.part(PartB) }
				class PartB extends PluginPart { a = this.$use.part(PartA) }
				@Plugin()
				class Owner extends BasePlugin { a = this.$use.part(PartA) }
			`,
			errors: [{ messageId: 'partIssue' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class Child extends PluginPart {}
				function factory() {
					@Plugin()
					class Nested extends BasePlugin { child = this.$use.part(Child) }
					return Nested
				}
			`,
			errors: [{ messageId: 'partTopLevel' }],
		},
	],
})

runRule('plugin-caller-view', pluxelRules['plugin-caller-view'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class Clean extends BasePlugin {
					static #internalCounter = 0
					declare static readonly $spec: typeof Schema
					private readonly state = { ok: true }
					run() { return Clean.#internalCounter }
				}
			`,
		},
		{
			// PluginPart is internal (not a Plugin dependency facade) and may use #private fields.
			code: `
				import { PluginPart } from '@pluxel/core'
				export class HelperPart extends PluginPart {
					#cache = new Map()
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class BadPrivate extends BasePlugin {
					#secret = 1
				}
			`,
			errors: [{ messageId: 'privateBrand' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class BadCallable extends BasePlugin {
					handle = () => 'nope'
				}
			`,
			errors: [{ messageId: 'callableField' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class BadBound extends BasePlugin {
					handle = this.run.bind(this)
					run() {}
				}
			`,
			errors: [{ messageId: 'callableField' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class BadDeclared extends BasePlugin {
					declare readonly token: string
				}
			`,
			errors: [{ messageId: 'declaredField' }],
		},
	],
})

runRule('plugin-no-process-exit', pluxelRules['plugin-no-process-exit'], {
	valid: [
		{ code: 'export function cli() { process.exit(1) }' },
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class Safe extends BasePlugin {
					run(process: { exit(code: number): void }) { process.exit(1) }
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class Bad extends BasePlugin {
					init() { process.exit(1) }
				}
			`,
			errors: [{ messageId: 'exit' }],
		},
		{
			code: `
				import { exit as die } from 'node:process'
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class BadNamed extends BasePlugin {
					init() { die(1) }
				}
			`,
			errors: [{ messageId: 'exit' }],
		},
		{
			code: `
				import * as proc from 'node:process'
				import { PluginPart } from '@pluxel/core'
				export class BadPart extends PluginPart {
					init() { proc.exit(1) }
				}
			`,
			errors: [{ messageId: 'exit' }],
		},
	],
})

// ============================================================================
// 3. Plugin config usage, DI, init, ref contracts (4 rules)
// ============================================================================

runRule('plugin-config-usage', pluxelRules['plugin-config-usage'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class Ok extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					init() {
						const timeout = this.config.timeout ?? 1000
						return timeout
					}
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class EarlyField extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					readonly value = this.config.value
				}
			`,
			errors: [{ messageId: 'earlyRead' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class EarlyDestructure extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					constructor() {
						super()
						const { config } = this
						void config
					}
				}
			`,
			errors: [{ messageId: 'earlyRead' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class Redefault extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					read() { return this.config ?? {} }
				}
			`,
			output: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class Redefault extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					read() { return this.config }
				}
			`,
			errors: [{ messageId: 'redefault' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				class RedefaultOr extends BasePlugin {
					private readonly config = this.$use.config(Schema)
					read() { return this.config || {} }
				}
			`,
			errors: [{ messageId: 'redefault' }],
		},
	],
})

runRule('plugin-di-contract', pluxelRules['plugin-di-contract'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { DbPlugin } from '@acme/db'
				export abstract class Cache extends BasePlugin {}
				@Plugin()
				export class Consumer extends BasePlugin {
					constructor(private readonly db: DbPlugin, private readonly cache: Cache) { super() }
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { DbPlugin } from '@acme/db'
				@Plugin()
				export class BadTypeOnly extends BasePlugin {
					constructor(private readonly db: DbPlugin) { super() }
				}
			`,
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { DbPlugin } from '@acme/db'
				@Plugin()
				export class BadDuplicate extends BasePlugin {
					constructor(a: DbPlugin, b: DbPlugin) { super() }
				}
			`,
			errors: [{ messageId: 'duplicate' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { DbPlugin } from '@acme/db'
				@Plugin()
				export class BadOptional extends BasePlugin {
					constructor(db?: DbPlugin) { super() }
				}
			`,
			errors: [{ messageId: 'invalidParam' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				class PlainHelper {}
				@Plugin()
				export class BadLocal extends BasePlugin {
					constructor(helper: PlainHelper) { super() }
				}
			`,
			errors: [{ messageId: 'unprovable' }],
		},
	],
})

runRule('plugin-init-contract', pluxelRules['plugin-init-contract'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin, definePluginRef, type PluginInit } from '@pluxel/core'
				import type { AuditPlugin } from '@acme/audit'
				const AuditRef = definePluginRef<AuditPlugin>()
				@Plugin()
				export class Good extends BasePlugin {
					protected override init(setup: PluginInit) {
						const audit = setup.optional(AuditRef)
						setup.attachTo(AuditRef, (target) => { void target })
						if (setup.signal.aborted) return
						void audit
					}
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'
				export abstract class BaseOtel extends BasePlugin {
					protected override async init(setup: PluginInit) { void setup.signal }
				}
				@Plugin({ provides: BaseOtel })
				export class OtelPlugin extends BaseOtel {
					protected override async init(setup: PluginInit) {
						await super.init(setup)
					}
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'
				@Plugin()
				export class BadDestructure extends BasePlugin {
					protected override init({ optional }: PluginInit) { void optional }
				}
			`,
			errors: [{ messageId: 'paramPattern' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, definePluginRef, type PluginInit } from '@pluxel/core'
				import type { AuditPlugin } from '@acme/audit'
				const AuditRef = definePluginRef<AuditPlugin>()
				@Plugin()
				export class BadConditional extends BasePlugin {
					protected override init(setup: PluginInit) {
						if (true) setup.optional(AuditRef)
					}
				}
			`,
			errors: [{ messageId: 'nonTopLevelCall' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, definePluginRef, type PluginInit } from '@pluxel/core'
				import type { AuditPlugin } from '@acme/audit'
				const AuditRef = definePluginRef<AuditPlugin>()
				@Plugin()
				export class BadAsyncAttach extends BasePlugin {
					protected override init(setup: PluginInit) {
						setup.attachTo(AuditRef, async (target) => { void target })
					}
				}
			`,
			errors: [{ messageId: 'asyncAttachTo' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, type PluginInit } from '@pluxel/core'
				@Plugin()
				export class BadEscape extends BasePlugin {
					protected override init(setup: PluginInit) {
						const alias = setup
						void alias
					}
				}
			`,
			errors: [{ messageId: 'escapedParam' }],
		},
		{
			code: `
				import { BasePlugin, definePluginRef, type PluginInit } from '@pluxel/core'
				import type { AuditPlugin } from '@acme/audit'
				const AuditRef = definePluginRef<AuditPlugin>()
				export abstract class BadAbstract extends BasePlugin {
					protected override init(setup: PluginInit) {
						setup.optional(AuditRef)
					}
				}
			`,
			errors: [{ messageId: 'abstractCall' }],
		},
	],
})

runRule('plugin-ref-contract', pluxelRules['plugin-ref-contract'], {
	valid: [
		{
			code: `
				import { definePluginRef, defineServiceRef } from '@pluxel/core'
				import type { AuditPlugin } from '@acme/audit'
				import { validateWorkbenchPortableValue, type Workbench } from '@pluxel/workbench'
				const AuditRef = definePluginRef<AuditPlugin>()
				const WorkbenchRef = defineServiceRef<Workbench>()
				void [AuditRef, WorkbenchRef, validateWorkbenchPortableValue]
			`,
		},
		{
			// Service installer files may value-import a service they install while also creating a ref.
			code: `
				import { defineServiceRef } from '@pluxel/core'
				import { Search } from './search'
				const SearchRef = defineServiceRef<Search>()
				export const plan = [SearchRef, new Search()]
			`,
		},
	],
	invalid: [
		{
			code: `import { definePluginRef } from '@pluxel/core'\nimport { AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>()`,
			output: `import { definePluginRef } from '@pluxel/core'\nimport type { AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>()`,
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			// Upgrades all-inline `import { type T }` to `import type { T }` for verbatimModuleSyntax erasure.
			code: `import { definePluginRef } from '@pluxel/core'\nimport { type AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>()`,
			output: `import { definePluginRef } from '@pluxel/core'\nimport type { AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>()`,
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			// defineServiceRef<Workbench>() also catches accidental value imports!
			code: `import { defineServiceRef } from '@pluxel/core'\nimport { Workbench } from '@pluxel/workbench'\nconst WorkbenchRef = defineServiceRef<Workbench>()`,
			output: `import { defineServiceRef } from '@pluxel/core'\nimport type { Workbench } from '@pluxel/workbench'\nconst WorkbenchRef = defineServiceRef<Workbench>()`,
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: `import { defineServiceRef } from '@pluxel/core'\nimport { Workbench, validateWorkbenchPortableValue } from '@pluxel/workbench'\nconst WorkbenchRef = defineServiceRef<Workbench>()\nvoid validateWorkbenchPortableValue`,
			output: `import { defineServiceRef } from '@pluxel/core'\nimport { type Workbench, validateWorkbenchPortableValue } from '@pluxel/workbench'\nconst WorkbenchRef = defineServiceRef<Workbench>()\nvoid validateWorkbenchPortableValue`,
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: `import { definePluginRef } from '@pluxel/core'\nimport type { AuditPlugin } from '@acme/audit'\nexport const AuditRef = definePluginRef<AuditPlugin>()`,
			errors: [{ messageId: 'exported' }],
		},
		{
			code: `import { definePluginRef } from '@pluxel/core'\nimport type { AuditPlugin } from '@acme/audit'\nfunction make() { return definePluginRef<AuditPlugin>() }`,
			errors: [{ messageId: 'nonTopLevel' }],
		},
		{
			code: `import { definePluginRef } from '@pluxel/core'\nimport type { AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>(1 as any)`,
			errors: [{ messageId: 'runtimeArgs' }],
		},
		{
			code: `import { definePluginRef } from '@pluxel/core'\nimport { AuditPlugin } from '@acme/audit'\nconst AuditRef = definePluginRef<AuditPlugin>()\nvoid AuditPlugin`,
			errors: [{ messageId: 'mixed' }],
		},
	],
})

// ============================================================================
// 4. Plugin $spec sync (1 rule)
// ============================================================================

runRule('plugin-spec-sync', pluxelRules['plugin-spec-sync'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					declare static readonly $spec: typeof CounterConfig
					private readonly config = this.$use.config(CounterConfig)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class NamespacedPlugin extends BasePlugin {
					declare public static readonly $spec: typeof Schemas.CounterConfig
					private readonly config = this.$use.config(Schemas.CounterConfig)
				}
			`,
		},
		{
			// Explicit StandardSchemaV1 annotations live on the named constant so TypeScript checks the assignment.
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				const ExplicitConfig: StandardSchemaV1<{ port?: number }, { port: number }> = makeSchema()
				@Plugin()
				export class ExplicitPlugin extends BasePlugin {
					declare static readonly $spec: typeof ExplicitConfig
					private readonly config = this.$use.config(ExplicitConfig)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class SatisfiesPlugin extends BasePlugin {
					declare static readonly $spec: typeof CounterConfig
					private readonly config = this.$use.config(CounterConfig satisfies StandardSchemaV1)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {
					declare static readonly $spec: typeof CacheConfig
					private readonly config = this.$use.config(CacheConfig)
				}
				@Plugin()
				export class SearchPlugin extends BasePlugin {
					declare static readonly $spec: {
						readonly config: typeof SearchConfig
						readonly parts: { readonly cache: typeof CachePart }
					}
					private readonly config = this.$use.config(SearchConfig)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					private readonly config = this.$use.config(CounterConfig)
				}
			`,
			output: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					declare static readonly $spec: typeof CounterConfig
					private readonly config = this.$use.config(CounterConfig)
				}
			`,
			errors: [{ messageId: 'missingSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					declare static readonly $spec: typeof OldConfig
					private readonly config = this.$use.config(NewConfig)
				}
			`,
			output: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					declare static readonly $spec: typeof NewConfig
					private readonly config = this.$use.config(NewConfig)
				}
			`,
			errors: [{ messageId: 'outOfSync' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {
					declare static readonly $spec: typeof CacheConfig
					private readonly config = this.$use.config(CacheConfig)
				}
				@Plugin()
				export class SearchPlugin extends BasePlugin {
					declare static readonly $spec: {
						readonly config: typeof SearchConfig
						readonly parts: { readonly cache: typeof OldCachePart }
					}
					private readonly config = this.$use.config(SearchConfig)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
			output: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {
					declare static readonly $spec: typeof CacheConfig
					private readonly config = this.$use.config(CacheConfig)
				}
				@Plugin()
				export class SearchPlugin extends BasePlugin {
					declare static readonly $spec: { readonly config: typeof SearchConfig; readonly parts: { readonly cache: typeof CachePart } }
					private readonly config = this.$use.config(SearchConfig)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
			errors: [{ messageId: 'outOfSync' }],
		},
		{
			// Rejects handwritten schema types instead of silently trusting or overwriting them.
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class Server extends BasePlugin {
					declare static readonly $spec: StandardSchemaV1<{ port: string }, { port: string }>
					private readonly config = this.$use.config(Config)
				}
			`,
			errors: [{ messageId: 'nonTypeofConfigSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class StructuralServer extends BasePlugin {
					declare static readonly $spec: { readonly '~standard': StandardSchemaV1.Props<{ port: string }, { port: string }> }
					private readonly config = this.$use.config(Config)
				}
			`,
			errors: [{ messageId: 'nonTypeofConfigSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class ImportQueryServer extends BasePlugin {
					declare static readonly $spec: typeof import('./other').Config
					private readonly config = this.$use.config(Config)
				}
			`,
			errors: [{ messageId: 'nonTypeofConfigSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class ObjectFormServer extends BasePlugin {
					declare static readonly $spec: {
						readonly config: StandardSchemaV1<{ port: string }, { port: string }>
						readonly parts: { readonly cache: typeof CachePart }
					}
					private readonly config = this.$use.config(Config)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
			errors: [{ messageId: 'nonTypeofConfigSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class HandwrittenPartServer extends BasePlugin {
					declare static readonly $spec: {
						readonly config: typeof Config
						readonly parts: { readonly cache: FakePartCtor }
					}
					private readonly config = this.$use.config(Config)
					private readonly cache = this.$use.part(CachePart)
				}
			`,
			errors: [{ messageId: 'nonTypeofPartSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class ExplicitPlugin extends BasePlugin {
					declare static readonly $spec: StandardSchemaV1<{ port?: number }, { port: number }>
					private readonly config = this.$use.config(makeSchema())
				}
			`,
			errors: [{ messageId: 'inlineConfigSchema' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class InlineMismatchedPlugin extends BasePlugin {
					declare static readonly $spec: typeof OtherConfig
					private readonly config = this.$use.config(v.object({ port: v.number() }))
				}
			`,
			errors: [{ messageId: 'inlineConfigSchema' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class InlineMissingSpecPlugin extends BasePlugin {
					private readonly config = this.$use.config(v.object({ port: v.number() }))
				}
			`,
			errors: [{ messageId: 'inlineConfigSchema' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class CastConfigPlugin extends BasePlugin {
					declare static readonly $spec: typeof Config
					private readonly config = this.$use.config(
						Config as StandardSchemaV1<{ port: string }, { port: string }>,
					)
				}
			`,
			errors: [{ messageId: 'inlineConfigSchema' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class HiddenSpec extends BasePlugin {
					declare protected static readonly $spec: typeof Config
					private readonly config = this.$use.config(Config)
				}
			`,
			errors: [{ messageId: 'invalidModifier' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class OptionalSpecPlugin extends BasePlugin {
					declare static readonly $spec: { readonly config?: typeof Config }
					private readonly config = this.$use.config(Config)
				}
			`,
			errors: [{ messageId: 'invalidShape' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class OptionalPartSpecPlugin extends BasePlugin {
					declare static readonly $spec: { readonly parts: { readonly cache?: typeof CachePart } }
					private readonly cache = this.$use.part(CachePart)
				}
			`,
			errors: [{ messageId: 'invalidShape' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					static readonly $spec = CounterConfig
					private readonly config = this.$use.config(CounterConfig)
				}
			`,
			errors: [{ messageId: 'runtimeSpec' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class CounterPlugin extends BasePlugin {
					declare static readonly $spec: typeof CounterConfig
					private readonly config = this.$use.config(CounterConfig)
				}
				console.log(CounterPlugin.$spec)
			`,
			errors: [{ messageId: 'runtimeRead' }],
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class StalePlugin extends BasePlugin {
					declare static readonly $spec: typeof OldConfig
				}
			`,
			output: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class StalePlugin extends BasePlugin {
				}
			`,
			errors: [{ messageId: 'emptySpec' }],
		},
		{
			// Does not silently delete a handwritten $spec when config/parts are absent.
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				@Plugin()
				export class StaleHandwrittenPlugin extends BasePlugin {
					declare static readonly $spec: StandardSchemaV1<{ port: number }, { port: number }>
				}
			`,
			errors: [{ messageId: 'emptySpec' }],
		},
	],
})

it('does not erase a removed Part’s handwritten type while fixing a stale schema reference', () => {
	const code = `import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin()
export class Renamed extends BasePlugin {
	declare static readonly $spec: { readonly config: typeof Old; readonly parts: { readonly removed: CustomPart } }
	private readonly config = this.$use.config(Current)
}`
	const result = fixSource(code, '/renamed.ts')
	expect(result.code).toBe(code)
	expect(result.diagnostics).toMatchObject([{ rule: 'plugin-spec-sync' }])
})

it('refuses to overwrite handwritten $spec or inline config schemas in cross-file part checks', () => {
	const check = (code: string, className: string) => {
		const { program, errors } = parseSync('/cross-file.ts', code, {
			lang: 'ts',
			sourceType: 'module',
		})
		expect(errors).toEqual([])
		const classNode = indexModule(program as unknown as EstreeNode).classesByName.get(className)!
		return checkCrossFilePartSpec({
			code,
			classNode,
			className,
			requiredPartFields: ['cache'],
		})
	}

	const inlineIssue = check(
		`import { BasePlugin, Plugin } from '@pluxel/core'
import { CachePart } from './cache'
@Plugin()
export class InlineOwner extends BasePlugin {
	private readonly config = this.$use.config(makeSchema())
	private readonly cache = this.$use.part(CachePart)
}`,
		'InlineOwner',
	)
	expect(inlineIssue?.edit).toBeUndefined()
	expect(inlineIssue?.message).toContain('inline expression')

	const handwrittenIssue = check(
		`import { BasePlugin, Plugin } from '@pluxel/core'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { CachePart } from './cache'
@Plugin()
export class HandwrittenOwner extends BasePlugin {
	declare static readonly $spec: StandardSchemaV1<{ port: string }, { port: string }>
	private readonly config = this.$use.config(Config)
	private readonly cache = this.$use.part(CachePart)
}`,
		'HandwrittenOwner',
	)
	expect(handwrittenIssue?.edit).toBeUndefined()
	expect(handwrittenIssue?.message).toContain('missing configured PluginPart fields: cache')

	const typeofIssue = check(
		`import { BasePlugin, Plugin } from '@pluxel/core'
import { CachePart } from './cache'
@Plugin()
export class NamedOwner extends BasePlugin {
	declare static readonly $spec: typeof Config
	private readonly config = this.$use.config(Config)
	private readonly cache = this.$use.part(CachePart)
}`,
		'NamedOwner',
	)
	expect(typeofIssue?.edit?.text).toBe(
		'declare static readonly $spec: { readonly config: typeof Config; readonly parts: { readonly cache: typeof CachePart } }',
	)
})

// ============================================================================
// 5. Application assembly & external plugins (2 rules)
// ============================================================================

runRule('app-assembly-contract', pluxelRules['app-assembly-contract'], {
	valid: [
		{
			code: `import { defineHostApplication, plugin } from '@pluxel/host'
				const wrapped = plugin(Foo)
				const unused = undefined
				defineHostApplication(() => ({
					plugins: [wrapped, plugin(Foo.fork('a'), { deploy: false, autoStart: true, ...options }),
					plugin(Foo.fork('b'), { deploy: false, dependencyOverrides: undefined }),
					plugin(Foo.fork('c'), { deploy: false, dependencyOverrides: unused }),
					plugin(Foo.fork('d'), { deploy: false, dependencyOverrides: pick() })],
				}))`,
		},
		{
			code: `import { defineHostApplication, plugin } from '@pluxel/host'
				function custom(plugin) {
					return defineHostApplication(() => ({plugins: [plugin(Foo, {deploy: true})]}))
				}
				function build(defineHostApplication) {
					return defineHostApplication(() => ({plugins: [Foo, Foo]}))
				}
				defineHostApplication((plugin) => ({plugins: [plugin(Foo, {deploy: true})]}))`,
		},
		{
			code: `
				import { defineHostApplication, plugin } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => {
					const east = InvoicePlugin.fork('east')
					return {
						plugins: [
							plugin(InvoicePlugin, { autoStart: false }),
							plugin(east, { config: { region: 'east' } }),
							plugin(InvoicePlugin.fork('west'), { deploy: false, config: { region: 'west' } }),
						],
					}
				})
			`,
		},
		{
			// Dynamic spread is conservatively allowed.
			code: `
				import { defineApplication } from '@pluxel/host/application'
				import { InvoicePlugin } from '@acme/invoice'
				const base = [InvoicePlugin]
				export const app = defineApplication(() => ({
					plugins: [...base, InvoicePlugin.fork('east')],
				}))
			`,
		},
	],
	invalid: [
		{
			code: `import { defineHostApplication, plugin } from '@pluxel/host'
				defineHostApplication(() => ({plugins: [plugin(Foo, { deploy: false })]}))`,
			errors: [{ messageId: 'defaultDeploy' }],
		},
		{
			code: `import * as host from '@pluxel/host/application'
				host.defineApplication(() => {
					const options = { forks: [] }
					return { plugins: [host.plugin(Foo, options)] }
				})`,
			errors: [{ messageId: 'nestedForks' }],
		},
		{
			code: `import { defineHostApplication } from '@pluxel/host'
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin() class Foo extends BasePlugin {}
				defineHostApplication(() => ({plugins: [Foo, Foo.fork('a')]}))`,
			errors: [{ messageId: 'notForkable' }],
		},
		...['', ' spaced ', 'a/b', 'a'.repeat(65)].map((id) => ({
			code: `import { defineHostApplication } from '@pluxel/host'
				const region = ${JSON.stringify(id)}
				defineHostApplication(() => ({plugins: [Foo, Foo.fork(region)]}))`,
			errors: [{ messageId: 'invalidForkId' }],
		})),
		{
			code: `
				import { defineHostApplication } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => ({
					plugins: [InvoicePlugin.fork('east')],
				}))
			`,
			errors: [{ messageId: 'orphanFork' }],
		},
		{
			code: `
				import { defineHostApplication, plugin } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => ({
					plugins: [InvoicePlugin, plugin(InvoicePlugin)],
				}))
			`,
			errors: [{ messageId: 'duplicateDefault' }],
		},
		{
			code: `
				import { defineApplication, plugin } from '@pluxel/host/embedded'
				import { InvoicePlugin } from '@acme/invoice'
				const app = defineApplication(() => ({
					plugins: [InvoicePlugin, InvoicePlugin.fork('east'), plugin(InvoicePlugin.fork('east'))],
				}))
				export default app
			`,
			errors: [{ messageId: 'duplicateFork' }],
		},
		{
			code: `
				import { defineHostApplication } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => ({
					plugins: [{ plugin: InvoicePlugin }],
				}))
			`,
			errors: [{ messageId: 'bareObject' }],
		},
		{
			code: `
				import { defineHostApplication, plugin } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => ({
					plugins: [
						InvoicePlugin,
						plugin(InvoicePlugin.fork('east'), { deploy: false, autoStart: true }),
					],
				}))
			`,
			errors: [{ messageId: 'deployFalseAutoStart' }],
		},
		{
			code: `
				import { defineHostApplication, plugin } from '@pluxel/host'
				import { InvoicePlugin } from '@acme/invoice'
				export default defineHostApplication(() => ({
					plugins: [
						InvoicePlugin,
						plugin(InvoicePlugin.fork('east'), { deploy: false, dependencyOverrides: [] }),
					],
				}))
			`,
			errors: [{ messageId: 'deployFalseOverrides' }],
		},
	],
})

runRule('app-external-plugins', pluxelRules['app-external-plugins'], {
	valid: [
		{
			code: `
				import { definePluginRef } from '@pluxel/core'
				import { defineHostApplication } from '@pluxel/host'
				import type { DynamicPlugin } from '@acme/dynamic'
				const DynamicRef = definePluginRef<DynamicPlugin>()
				export default defineHostApplication(() => ({
					externalPlugins: [{ target: DynamicRef.nodeAddress(), autoStart: true }],
				}))
			`,
		},
		{
			code: `
				import { defineApplication } from '@pluxel/host/application'
				import { Dynamic } from '@acme/dynamic/control'
				export const app = defineApplication(() => ({
					externalPlugins: [{ target: Dynamic, autoStart: true }],
				}))
			`,
		},
	],
	invalid: [
		{
			code: `
				import { defineHostApplication } from '@pluxel/host'
				import { DynamicPlugin } from '@acme/dynamic'
				export default defineHostApplication(() => ({
					externalPlugins: [{ target: DynamicPlugin, autoStart: true }],
				}))
			`,
			errors: [{ messageId: 'unregisteredValueImport' }],
		},
		{
			// Factory-local const array and non-default defineApplication() are both caught.
			code: `
				import { defineApplication } from '@pluxel/host/application'
				import { DynamicPlugin } from '@acme/dynamic'
				export const app = defineApplication(() => {
					const ext = [{ target: DynamicPlugin.fork('east') }]
					return { externalPlugins: ext }
				})
			`,
			errors: [{ messageId: 'unregisteredValueImport' }],
		},
	],
})

// ============================================================================
// 6. Native checker, caching, formatting, and multi-pass in-process fixer
// ============================================================================

it('caches findings per Program and filters configurable groups cleanly', () => {
	const filename = '/cache-test.ts'
	const code = `import { BasePlugin, Plugin } from '@pluxel/core'
import { getLogger } from '@logtape/logtape'
@Plugin()
export class Orders extends BasePlugin {
	private readonly config = this.$use.config(Schema)
	readonly early = this.config
}
void getLogger`
	const { program, errors } = parseSync(filename, code, { lang: 'ts', sourceType: 'module' })
	expect(errors).toEqual([])
	const ast = program as unknown as EstreeNode
	const all = collectLintFindings(ast, code, filename, visitorKeys).map(({ rule }) => rule)
	expect(all).toEqual(['plugin-spec-sync', 'log-no-direct-get-logger', 'plugin-config-usage'])
	const noLog = collectLintFindings(ast, code, filename, visitorKeys, { logging: false }).map(
		({ rule }) => rule,
	)
	expect(noLog).toEqual(['plugin-spec-sync', 'plugin-config-usage'])

	const [first] = lintSource(program, code, filename)
	const start = code.indexOf('getLogger')
	expect(first).toEqual(
		expect.objectContaining({ rule: 'log-no-direct-get-logger', start, end: start + 9 }),
	)
	expect(formatLintDiagnostic(first!, code, filename)).toContain(
		`${filename}:2:${code.split('\n')[1]!.indexOf('getLogger') + 1} [pluxel/log-no-direct-get-logger]`,
	)
	expect(analyzeConfigDeclarations(ast, visitorKeys).fields).toHaveLength(1)
})

it('converges multiple overlapping fixes natively in-process without subprocesses', () => {
	const code = `import { BasePlugin, definePluginRef, defineServiceRef } from '@pluxel/core'
import { AuditPlugin } from '@acme/audit'
import { Workbench } from '@pluxel/workbench'
const AuditRef = definePluginRef<AuditPlugin>()
const WorkbenchRef = defineServiceRef<Workbench>()
export class Orders extends BasePlugin {
	private readonly config = this.$use.config(OrdersConfig)
	read() {
		logger.error('failed', { reason: error })
		return this.config ?? {}
	}
}
void [AuditRef, WorkbenchRef]`
	const result = fixSource(code, '/multi-fix.ts')
	expect(result.converged).toBe(true)
	expect(result.changed).toBe(true)
	expect(result.diagnostics).toEqual([])
	expect(result.code).toContain('import type { AuditPlugin }')
	expect(result.code).toContain('import type { Workbench }')
	expect(result.code).toContain('@Plugin()\nexport class Orders extends BasePlugin')
	expect(result.code).toContain('declare static readonly $spec: typeof OrdersConfig')
	expect(result.code).toContain("logger.error('failed', { error: error })")
	expect(result.code).toContain('return this.config\n')
})

it.each(['<Widget />', '<Widget.Panel />'])('preserves value imports used in %s', (jsx) => {
	const code = `import { definePluginRef } from '@pluxel/core'
import { Widget } from '@demo/widget'
const ref = definePluginRef<Widget>()
const view = ${jsx}`
	const result = fixSource(code, '/component.tsx')
	expect(result.changed).toBe(false)
	expect(result.diagnostics).toMatchObject([{ rule: 'plugin-ref-contract' }])
})

runRule('plugin-runtime-meta', pluxelRules['plugin-runtime-meta'], {
	valid: [
		'export const url = import.meta.url',
		"if ((import.meta.pluxel?.target ?? 'node') === 'node') {}",
		"if ((import.meta.pluxel?.catalog ?? 'open') === 'fixed') {}",
		"const target = import.meta.pluxel?.target ?? 'node'; void target",
		'const catalog = import.meta.pluxel?.catalog ?? `open`; void catalog',
	],
	invalid: [
		{
			code: "if (import.meta.pluxel?.target === 'node') {}",
			output: "if ((import.meta.pluxel?.target ?? 'node') === 'node') {}",
			errors: [{ messageId: 'missingFallback' }],
		},
		{
			code: "if (import.meta.pluxel.target === 'node') {}",
			output: "if ((import.meta.pluxel?.target ?? 'node') === 'node') {}",
			errors: [{ messageId: 'missingFallback' }],
		},
		{
			code: "if (import.meta.pluxel?.catalog === 'fixed') {}",
			output: "if ((import.meta.pluxel?.catalog ?? 'open') === 'fixed') {}",
			errors: [{ messageId: 'missingFallback' }],
		},
		{
			code: "const target = import.meta.pluxel.target ?? 'node'",
			output: "const target = import.meta.pluxel?.target ?? 'node'",
			errors: [{ messageId: 'nonOptional' }],
		},
		{
			code: "const target = import.meta.pluxel?.target ?? 'cloudflare'",
			output: "const target = import.meta.pluxel?.target ?? 'node'",
			errors: [{ messageId: 'wrongFallback' }],
		},
		{
			code: "if (import.meta.pluxel?.target ?? 'node' === 'node') {}",
			output: "if ((import.meta.pluxel?.target ?? 'node') === 'node') {}",
			errors: [{ messageId: 'wrongFallback' }],
		},
		{
			code: 'const { target } = import.meta.pluxel ?? {}',
			errors: [{ messageId: 'bareObject' }],
		},
		{
			code: 'const mode = import.meta.pluxel?.unknownProp',
			errors: [{ messageId: 'unknownProperty' }],
		},
	],
})

it('preserves comments around removed decorator options and stops at the fix budget', () => {
	const code = `import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin({forkable:true /* keep */, displayName:'Orders'})
export class Orders extends BasePlugin {}`
	expect(fixSource(code, '/decorator.ts', undefined, { maxPasses: 0 })).toMatchObject({
		changed: false,
		converged: false,
	})
	const fixed = fixSource(code, '/decorator.ts')
	expect(fixed.converged).toBe(true)
	expect(fixed.changed).toBe(true)
	expect(fixed.code).toContain('/* keep */')
	expect(fixed.code).toContain("displayName:'Orders'")
	expect(fixed.diagnostics).toEqual([])
})
