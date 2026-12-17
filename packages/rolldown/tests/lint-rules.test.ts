import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, expect, it } from 'vitest'
import { parseSync, visitorKeys } from 'oxc-parser'
import { analyzeConfigDeclarations } from '../src/compiler/config-declarations.ts'
import { lintSource, collectLintFindings, formatLintDiagnostic } from '../src/lint/checker.ts'
import { pluxelRules } from '../src/lint/oxlint-fixer.ts'
import { pluxelRulePolicy, resolveLintGroups, type PluxelRuleName } from '../src/lint/rule-set.ts'
import type { EstreeNode } from '../src/compiler/ast.ts'
import type { OxRule } from '../src/lint/types.ts'

RuleTester.describe = describe
RuleTester.it = it

it('advertises the remediation supported by every registered source rule', () => {
	const rules = Object.values(pluxelRulePolicy)
	expect(rules).toHaveLength(16)
	expect(
		rules.filter(({ category, mandatory }) => category === 'correctness' && mandatory),
	).toHaveLength(13)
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
	it(`${name} shares acceptance and rejection with source checks`, () => {
		function rejects(code: string, filename = 'test.ts') {
			const { program, errors } = parseSync(filename, code, { lang: 'ts', sourceType: 'module' })
			expect(errors).toEqual([])
			return lintSource(program, code, filename).some(({ rule }) => rule === name)
		}
		const cases: { code: string; filename?: string; expected: boolean }[] = []
		for (const input of tests.valid ?? []) {
			const { code, filename } = typeof input === 'string' ? { code: input } : input
			cases.push({ code, filename, expected: false })
		}
		for (const { code, filename, output } of tests.invalid ?? []) {
			cases.push({ code, filename, expected: true })
			if (typeof output === 'string') cases.push({ code: output, filename, expected: false })
		}
		for (const { code, filename, expected } of cases) {
			expect({ code, rejected: rejects(code, filename) }).toEqual({ code, rejected: expected })
		}
	})
}

runRule('log-no-rendered-error', pluxelRules['log-no-rendered-error'], {
	valid: [
		{ code: "logger.error('failed', { error })" },
		{ code: 'logger.error((l) => l`failed ${label}`)' },
		{ code: "logger.with({ error }).error('failed')" },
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
			code: "logger.error('failed: ' + String(error))",
			errors: [{ messageId: 'rendered' }],
		},
		{
			code: 'logger.fatal`failed ${error}`',
			errors: [{ messageId: 'rendered' }],
		},
	],
})

runRule('log-canonical-error-prop', pluxelRules['log-canonical-error-prop'], {
	valid: [
		{ code: "logger.error('failed', { error })" },
		{ code: 'logger.warn({ err })' },
		{ code: "logger.with({ error }).error('failed')" },
		{ code: "logger.error('failed', () => ({ error, debug: details() }))" },
	],
	invalid: [
		{
			code: "logger.error('failed', { e })",
			output: "logger.error('failed', { error: e })",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{ messageId: 'renameToError', output: "logger.error('failed', { error: e })" },
					],
				},
			],
		},
		{
			code: "logger.error('failed', { reason: error, cause: err })",
			output: null,
			errors: [{ messageId: 'alias' }, { messageId: 'alias' }],
		},
		{
			code: "logger.error('failed', { exception: error })",
			output: "logger.error('failed', { error: error })",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{ messageId: 'renameToError', output: "logger.error('failed', { error: error })" },
					],
				},
			],
		},
		{
			code: 'logger.warn({ error, err })',
			errors: [{ messageId: 'duplicate' }],
		},
		{
			code: "logger.with({ cause: error }).error('failed')",
			output: "logger.with({ error: error }).error('failed')",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{ messageId: 'renameToError', output: "logger.with({ error: error }).error('failed')" },
					],
				},
			],
		},
		{
			code: "logger.warn('failed', { reason: err })",
			output: "logger.warn('failed', { err: err })",
			errors: [
				{
					messageId: 'alias',
					suggestions: [
						{ messageId: 'renameToErr', output: "logger.warn('failed', { err: err })" },
					],
				},
			],
		},
		{
			code: "logger.error('failed', { error: String(error) })",
			errors: [{ messageId: 'raw' }],
		},
	],
})

runRule('configs-use-top-level-class', pluxelRules['configs-use-top-level-class'], {
	valid: [
		"import { Plugin } from '@pluxel/core'; @Plugin() class P { cfg = this.$use.config(schema) }",
		"import * as c from '@pluxel/core'; class Part extends c.PluginPart { cfg = this['$use'].config(schema) }",
		'class Other { init() { return this.$use.config(schema) } }',
	],
	invalid: [
		...[
			'init() { this.$use.config(schema) }',
			'constructor() { this.$use.config(schema) }',
			'static cfg = this.$use.config(schema)',
			'cfg = () => this.$use.config(schema)',
			'[key] = this.$use.config(schema)',
		].map((member) => ({
			code: `import { Plugin as Mark } from '@pluxel/core'; @Mark() class P { ${member} }`,
			errors: [{ messageId: 'topLevel' }],
		})),
		{
			code: 'function make() { return class { cfg = this.$use.config(schema) } }',
			errors: [{ messageId: 'topLevel' }],
		},
	],
})

runRule('configs-use-no-private-field', pluxelRules['configs-use-no-private-field'], {
	valid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				class PluginA extends BasePlugin {
					#config = this.$use.config(ConfigSchema)
				}
			`,
			errors: [{ messageId: 'privateField' }],
		},
	],
})

runRule('configs-use-no-early-read', pluxelRules['configs-use-no-early-read'], {
	valid: [
		"import { Plugin } from '@pluxel/core'; @Plugin() class P { cfg = this.$use.config(schema); deferred = () => this.cfg }",
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return this.config
					}
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					ready = this.config
				}
			`,
			errors: [{ messageId: 'earlyRead' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					constructor() {
						super()
						void this.config
					}
				}
			`,
			errors: [{ messageId: 'earlyRead' }],
		},
	],
})

runRule('configs-use-no-redefault', pluxelRules['configs-use-no-redefault'], {
	valid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return this.config
					}
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return this.config ?? {}
					}
				}
			`,
			output: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return this.config
					}
				}
			`,
			errors: [{ messageId: 'redefault' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return this.config || {}
					}
				}
			`,
			errors: [{ messageId: 'redefault' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return (this.config ??= {})
					}
				}
			`,
			output: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
					override init() {
						return (this.config)
					}
				}
			`,
			errors: [{ messageId: 'redefault' }],
		},
	],
})

runRule('plugin-no-process-exit', pluxelRules['plugin-no-process-exit'], {
	valid: [
		"import { Plugin } from 'another-framework'; @Plugin() class Other { stop() { process.exit(0) } }",
		"import { Plugin as Mark } from '@pluxel/core'; function nested(Mark) { @Mark() class Other { stop() { process.exit(0) } } }",
		"import { Plugin as Mark } from '@pluxel/core'; @Mark() class P { run(process) { process.exit(0) } }",
		"import { Plugin as Mark } from '@pluxel/core'; @Mark() class P { run() { if (cond) { var process = other }; process.exit(0) } }",
		{
			code: `
				process.exit(1)
			`,
		},
		{
			code: `
				class HostEntrypoint {
					stop() {
						process.exit(1)
					}
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin as Mark } from '@pluxel/core'
				@Mark({ displayName: 'Plugin P' })
				class P extends BasePlugin {
					override init() {
						throw new Error('not ready')
					}
				}
			`,
		},
	],
	invalid: [
		{
			code: "import * as core from '@pluxel/core'; class P extends core.PluginPart { run() { process['exit'](0) } }",
			errors: [{ messageId: 'exit' }],
		},
		{
			code: `
				import { BasePlugin, Plugin as Mark } from '@pluxel/core'
				@Mark({ displayName: 'Plugin P' })
				class P extends BasePlugin {
					override init() {
						process.exit(1)
					}
				}
			`,
			errors: [{ messageId: 'exit' }],
		},
		{
			code: `
				import { BasePlugin, Plugin as Mark } from '@pluxel/core'
				@Mark({ displayName: 'Plugin P' })
				class P extends BasePlugin {
					override init() {
						setTimeout(() => process.exit(1), 10)
					}
				}
			`,
			errors: [{ messageId: 'exit' }],
		},
	],
})

runRule('no-direct-logtape-get-logger', pluxelRules['no-direct-logtape-get-logger'], {
	valid: [
		"import { type getLogger } from '@logtape/logtape'",
		"import * as lt from '@logtape/logtape'; function local(lt) { return lt.getLogger() }",
		"import * as lt from '@logtape/logtape'; 'lt'.getLogger()",
		{
			filename: '/repo/packages/core/src/logging/debug.ts',
			code: "import * as lt from '@logtape/logtape'; lt.getLogger()",
		},
		{
			filename: '/repo/packages/core/src/logger/debug.ts',
			code: "import { getLogger } from '@logtape/logtape'",
		},
		{
			filename: '/repo/packages/runtime/src/services/Foo.ts',
			code: "import type { Logger } from '@logtape/logtape'",
		},
	],
	invalid: [
		{
			code: "import * as lt from '@logtape/logtape'; lt['getLogger']('orders')",
			errors: [{ messageId: 'direct' }],
		},
		{
			filename: '/repo/packages/runtime/src/services/Foo.ts',
			code: "import { getLogger } from '@logtape/logtape'",
			errors: [{ messageId: 'direct' }],
		},
	],
})

const baseImport = "import { BasePlugin } from '@pluxel/core'"
const markedImport = "import { BasePlugin, Plugin } from '@pluxel/core'"
const namespaceImport = "import * as framework from '@pluxel/core'"
const refImport = "import { definePluginRef as ref } from '@pluxel/core'"

runRule(
	'plugin-base-class-requires-plugin-registration',
	pluxelRules['plugin-base-class-requires-plugin-registration'],
	{
		valid: [
			`${markedImport}\n@Plugin({ displayName: 'A' }) export class A extends BasePlugin {}`,
			`${baseImport}\nabstract class A extends BasePlugin {}`,
			`${baseImport}\nexport declare class A extends BasePlugin {}`,
			`${namespaceImport}\n@framework.Plugin() class A extends framework.BasePlugin {}`,
			"import { BasePlugin } from 'another-framework'; class A extends BasePlugin {}",
			"import { BasePlugin as B, Plugin as Mark } from '@pluxel/core'; @Mark() class A extends B {}",
		],
		invalid: [
			{
				code: `${baseImport}\nexport class A extends BasePlugin {}`,
				output: `${markedImport}\n@Plugin()\nexport class A extends BasePlugin {}`,
				errors: [{ messageId: 'missing' }],
			},
			{
				code: `${namespaceImport}\nexport class A extends framework.BasePlugin {}`,
				output: `${namespaceImport}\n@framework.Plugin()\nexport class A extends framework.BasePlugin {}`,
				errors: [{ messageId: 'missing' }],
			},
			{
				code: "import { BasePlugin as B, Plugin as Mark } from '@pluxel/core'; class A extends B {}",
				output:
					"import { BasePlugin as B, Plugin as Mark } from '@pluxel/core'; @Mark()\nclass A extends B {}",
				errors: [{ messageId: 'missing' }],
			},
			{
				code: `${baseImport}\nconst Plugin = 1; export class A extends BasePlugin {}`,
				output: null,
				errors: [{ messageId: 'missing' }],
			},
			{
				code: `${markedImport}\nclass A extends BasePlugin {}\nPlugin({ displayName: 'kept' })(A)`,
				output: null,
				errors: [{ messageId: 'missing' }],
			},
		],
	},
)

const pluginRefImport = "import { Provider as P } from 'providers'"
const pluginRefSource = `${refImport}\n${pluginRefImport}\nconst target = ref<P>()`
runRule('plugin-ref-type-import', pluxelRules['plugin-ref-type-import'], {
	valid: [
		pluginRefSource.replace(pluginRefImport, "import type { Provider as P } from 'providers'"),
		pluginRefSource.replace("'@pluxel/core'", "'another-framework'"),
		`${refImport}\nclass P {}; const target = ref<P>()`,
	],
	invalid: [
		{
			code: pluginRefSource,
			output: pluginRefSource.replace('import { Provider', 'import type { Provider'),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code:
				pluginRefSource +
				'; interface Shape extends P {} type Detail = P.Detail; export type { P }; function f(P: number) { return P }',
			output:
				pluginRefSource.replace('import { Provider', 'import type { Provider') +
				'; interface Shape extends P {} type Detail = P.Detail; export type { P }; function f(P: number) { return P }',
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: pluginRefSource.replace('Provider as P', 'value, Provider as P'),
			output: pluginRefSource.replace('Provider as P', 'value, type Provider as P'),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: pluginRefSource.replace('Provider as P', 'type /*keep*/ T, type Provider as P'),
			output: pluginRefSource.replace(
				'import { Provider as P',
				'import type { /*keep*/ T, Provider as P',
			),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: pluginRefSource + '; new P()',
			output: null,
			errors: [{ messageId: 'mixed' }],
		},
		{
			code:
				pluginRefSource +
				`;\n${markedImport}\n@Plugin() class C extends BasePlugin {constructor(readonly p: P) { super() }}`,
			output: null,
			errors: [{ messageId: 'mixed' }],
		},
		{
			code:
				pluginRefSource +
				`;\nimport { PluginPart as Part } from '@pluxel/core'; class C extends Part {constructor(readonly p: P) { super() }}`,
			output: null,
			errors: [{ messageId: 'mixed' }],
		},
	],
})

runRule(
	'plugin-constructor-canonical-dependencies',
	pluxelRules['plugin-constructor-canonical-dependencies'],
	{
		valid: [
			"import { Plugin } from 'another-framework'; @Plugin() class Other { constructor(key: string) {} }",
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { PluginB } from '@pluxel/plugin-b/backend'

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(pluginB: PluginB) {
							super()
							void pluginB
						}
					}
				`,
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { PluginB } from '@pluxel/plugin-b'

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(pluginB: PluginB) {
							super()
							void pluginB
						}
					}
				`,
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { PluginB as Dependency } from '@pluxel/plugin-b'

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(dependency: Dependency) {
							super()
							void dependency
						}
					}
				`,
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					abstract class PluginBackend extends BasePlugin {}

					@Plugin({ displayName: 'Plugin B' })
					class PluginB extends BasePlugin {}

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(backend: PluginBackend, pluginB: PluginB) {
							super()
							void backend
							void pluginB
						}
					}
				`,
			},
			{
				filename: '/repo/packages/core/tests/helper.ts',
				code: `
					import type { PluginB } from './PluginB'

					class Helper {
						constructor(pluginB: PluginB) {
							void pluginB
						}
					}
				`,
			},
		],
		invalid: [
			{
				code: "import { PluginPart as Part } from '@pluxel/core'; import type { Provider } from 'providers'; class P extends Part { constructor(provider: Provider) { super() } }",
				errors: [{ messageId: 'typeOnly' }],
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import type { PluginB } from '@pluxel/plugin-b'

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(pluginB: PluginB) {
							super()
							void pluginB
						}
					}
				`,
				errors: [{ messageId: 'typeOnly' }],
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { PluginB } from '@pluxel/plugin-b'
					type Dependency = PluginB

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(dependency: Dependency) {
							super()
							void dependency
						}
					}
				`,
				errors: [{ messageId: 'unprovable' }],
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { PluginB } from '@pluxel/plugin-b'
					import { PluginC } from '@pluxel/plugin-c'

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(dependency: PluginB | PluginC) {
							super()
							void dependency
						}
					}
				`,
				errors: [{ messageId: 'unprovable' }],
			},
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					interface PluginDependency {}

					@Plugin({ displayName: 'Plugin A' })
					class PluginA extends BasePlugin {
						constructor(dependency: PluginDependency) {
							super()
							void dependency
						}
					}
				`,
				errors: [{ messageId: 'unprovable' }],
			},
		],
	},
)

runRule('plugin-part-static-occurrences', pluxelRules['plugin-part-static-occurrences'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					readonly cache = this.$use.part(CachePart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class LeafPart extends PluginPart {}
				class BranchPart extends PluginPart {
					readonly leaf = this.$use.part(LeafPart)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					make() { return this.$use.part(CachePart) }
				}
			`,
			errors: [{ messageId: 'field' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {}
				class Helper { readonly cache = this.$use.part(CachePart) }
			`,
			errors: [{ messageId: 'owner' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					readonly cache = this.$use.part(makePart())
				}
			`,
			errors: [{ messageId: 'argument' }],
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				function defineOwner() {
					@Plugin() class Owner extends BasePlugin {
						readonly cache = this.$use.part(CachePart)
					}
				}
			`,
			errors: [{ messageId: 'topLevel' }],
		},
	],
})

runRule('plugin-part-class-contract', pluxelRules['plugin-part-class-contract'], {
	valid: [
		{
			code: "import { PluginPart } from '@pluxel/core'; class CachePart extends PluginPart { override init() {} }",
		},
		{
			code: "import { PluginPart } from '@pluxel/core'; class CachePart extends PluginPart { constructor(readonly cache: CachePlugin) { super() } }",
		},
	],
	invalid: [
		{
			code: "import { PluginPart as Part } from '@pluxel/core'; abstract class CachePart extends Part {}",
			errors: [{ messageId: 'abstract' }],
		},
		{
			code: "import * as core from '@pluxel/core'; @core.Plugin() class CachePart extends core.PluginPart {}",
			errors: [{ messageId: 'marked' }],
		},
	],
})

runRule('configs-use-single-object-schema', pluxelRules['configs-use-single-object-schema'], {
	valid: [
		...[
			'v.strictObject({})',
			'v.looseObject({})',
			'v.pipe(v.object({}))',
			'thirdParty.schema()',
		].map(
			(schema) => `import * as v from 'valibot'; class P { cfg = this.$use.config(${schema}) }`,
		),
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(v.object({ enabled: v.boolean() }))
				}
			`,
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.$use.config(ConfigSchema)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				@Plugin()
				class PluginA extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ enabled: v.boolean() }) }
					config = this.$use.config(PluginA[PLUXEL_SPEC].config)
				}
			`,
		},
	],
	invalid: [
		{
			code: "import { string as scalar } from 'valibot'; const a = scalar(); const b = a; class P { cfg = this.$use.config(b) }",
			errors: [{ messageId: 'nonObject' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					server = this.$use.config(ServerSchema)
					client = this.$use.config(ClientSchema)
				}
			`,
			errors: [{ messageId: 'multiple' }, { messageId: 'multiple' }],
		},
		{
			code: `
				import * as v from 'valibot'
				class PluginA extends BasePlugin {
					config = this.$use.config(v.string())
				}
			`,
			errors: [{ messageId: 'nonObject' }],
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				@Plugin()
				class PluginA extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.string() }
					config = this.$use.config(PluginA[PLUXEL_SPEC].config)
				}
			`,
			errors: [{ messageId: 'nonObject' }],
		},
	],
})

runRule('plugin-spec-sync', pluxelRules['plugin-spec-sync'], {
	valid: [
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin({ displayName: 'Counter' })
				export class CounterPlugin extends BasePlugin {}
			`,
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
				@Plugin({ displayName: 'Auth' })
				export class AuthPlugin extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: AuthConfig }
					private readonly config = this.$use.config(AuthConfig)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				@Plugin({ displayName: 'Worker' })
				export class WorkerPlugin extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { config: v.object({ concurrency: v.number() }) }
					private readonly config = this.$use.config(WorkerPlugin[PLUXEL_SPEC].config)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin, PluginPart } from '@pluxel/core'
				class PlainPart extends PluginPart {}
				class CachePart extends PluginPart {
					static readonly [PLUXEL_SPEC] = { config: CacheConfig }
					private readonly config = this.$use.config(CacheConfig)
				}
				@Plugin({ displayName: 'Search' })
				export class SearchPlugin extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { forkable: true, config: SearchConfig, parts: { cache: CachePart } } as const
					private readonly config = this.$use.config(SearchConfig)
					private readonly cache = this.$use.part(CachePart)
					private readonly plain = this.$use.part(PlainPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
				@Plugin()
				export class ForkOnly extends BasePlugin {
					static readonly [PLUXEL_SPEC] = { forkable: true } as const
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class PlainPart extends PluginPart {}
				@Plugin()
				export class PlainOwner extends BasePlugin {
					private readonly plain = this.$use.part(PlainPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin } from '@pluxel/core'
				export abstract class Capability extends BasePlugin {}
			`,
		},
	],
	invalid: [
		// Case 1a: missing [PLUXEL_SPEC] with named config schema -> inserts PLUXEL_SPEC import + static readonly [PLUXEL_SPEC]
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\tprivate readonly config = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: AuthConfig }',
				'\tprivate readonly config = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingSpec' }],
		},
		// Case 1b: missing [PLUXEL_SPEC] with namespace import + configured part
		{
			code: [
				"import * as core from '@pluxel/core'",
				'class CachePart extends core.PluginPart {',
				'\tstatic readonly [core.PLUXEL_SPEC] = { config: CacheConfig }',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@core.Plugin()',
				'class Owner extends core.BasePlugin {',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			output: [
				"import * as core from '@pluxel/core'",
				'class CachePart extends core.PluginPart {',
				'\tstatic readonly [core.PLUXEL_SPEC] = { config: CacheConfig }',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@core.Plugin()',
				'class Owner extends core.BasePlugin {',
				'\tstatic readonly [core.PLUXEL_SPEC] = { parts: { cache: CachePart } }',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingSpec' }],
		},
		// Case 2a: inline schema hoisting when [PLUXEL_SPEC] is missing
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				"import * as v from 'valibot'",
				'@Plugin()',
				'export class WorkerPlugin extends BasePlugin {',
				'\tprivate readonly config = this.$use.config(v.object({ concurrency: v.number() }))',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'",
				"import * as v from 'valibot'",
				'@Plugin()',
				'export class WorkerPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: v.object({ concurrency: v.number() }) }',
				'\tprivate readonly config = this.$use.config(WorkerPlugin[PLUXEL_SPEC].config)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'inlineHoist' }],
		},
		// Case 2b: inline schema hoisting when [PLUXEL_SPEC] already has forkable: true
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				"import * as v from 'valibot'",
				'@Plugin()',
				'export class WorkerPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'\tprivate readonly config = this.$use.config(v.object({ port: v.number() }))',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				"import * as v from 'valibot'",
				'@Plugin()',
				'export class WorkerPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true, config: v.object({ port: v.number() }) } as const',
				'\tprivate readonly config = this.$use.config(WorkerPlugin[PLUXEL_SPEC].config)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'inlineHoist' }],
		},
		// Case 3: part sync (adds newly configured Part, drops removed & unconfigured Parts, syncs config)
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin, PluginPart } from '@pluxel/core'",
				'class PlainPart extends PluginPart {}',
				'class CachePart extends PluginPart {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: CacheConfig }',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: OldConfig, parts: { stale: OldPart, plain: PlainPart } }',
				'\tconfig = this.$use.config(NewConfig)',
				'\tcache = this.$use.part(CachePart)',
				'\tplain = this.$use.part(PlainPart)',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin, PluginPart } from '@pluxel/core'",
				'class PlainPart extends PluginPart {}',
				'class CachePart extends PluginPart {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: CacheConfig }',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: NewConfig, parts: { cache: CachePart } }',
				'\tconfig = this.$use.config(NewConfig)',
				'\tcache = this.$use.part(CachePart)',
				'\tplain = this.$use.part(PlainPart)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'outOfSync' }],
		},
		// Case 4a: missing readonly / static modifier
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\t[PLUXEL_SPEC] = { config: AuthConfig }',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { config: AuthConfig }',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingModifier' }],
		},
		// Case 4b: forkable: true missing `as const`
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class ForkablePlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true }',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class ForkablePlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingAsConst' }],
		},
		// Case 5a: empty [PLUXEL_SPEC] cleanup + removes unused PLUXEL_SPEC import
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class CounterPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = {}',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class CounterPlugin extends BasePlugin {',
				'}',
			].join('\n'),
			errors: [{ messageId: 'emptySpec' }],
		},
		// Case 5b: empty [PLUXEL_SPEC] cleanup keeps PLUXEL_SPEC import when used by another class
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class FirstPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = {}',
				'}',
				'@Plugin()',
				'export class SecondPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class FirstPlugin extends BasePlugin {',
				'}',
				'@Plugin()',
				'export class SecondPlugin extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			errors: [{ messageId: 'emptySpec' }],
		},
		// Conservative fallback: non-plain-object [PLUXEL_SPEC] -> diagnostic only, no autofix
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class DynamicSpec extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = sharedSpec',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'invalidShape' }],
		},
		// Conservative fallback: unknown key or forkable on PluginPart -> diagnostic only
		{
			code: [
				"import { PLUXEL_SPEC, PluginPart } from '@pluxel/core'",
				'export class BadPart extends PluginPart {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'invalidShape' }],
		},
		// Conservative fallback: cross-package Part whose config cannot be statically proven -> diagnostic only
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				"import { ExternalPart } from '@acme/parts'",
				'@Plugin()',
				'export class Owner extends BasePlugin {',
				'\text = this.$use.part(ExternalPart)',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'uncertainPart' }],
		},
		// Conservative fallback: PLUXEL_SPEC name conflict in module scope -> diagnostic only
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'const PLUXEL_SPEC = Symbol()',
				'@Plugin()',
				'export class ConflictPlugin extends BasePlugin {',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'missingSpec' }],
		},
		// Abstract class with [PLUXEL_SPEC] -> diagnostic only
		{
			code: [
				"import { BasePlugin, PLUXEL_SPEC } from '@pluxel/core'",
				'export abstract class Cap extends BasePlugin {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'abstractSpec' }],
		},
		// Non-plugin/non-part class with [PLUXEL_SPEC] -> diagnostic only
		{
			code: [
				"import { PLUXEL_SPEC } from '@pluxel/core'",
				'export class Plain {',
				'\tstatic readonly [PLUXEL_SPEC] = { forkable: true } as const',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'invalidOwner' }],
		},
	],
})

runRule(
	'external-plugins-no-unregistered-value-import',
	pluxelRules['external-plugins-no-unregistered-value-import'],
	{
		valid: [
			{
				code: `
					import { definePluginRef } from '@pluxel/core'
					import { defineApplication, plugin } from '@pluxel/host'
					import type { ExternalPlugin } from '@acme/external'
					const ExternalRef = definePluginRef<ExternalPlugin>()
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: ExternalRef }],
					}))
				`,
			},
			{
				code: `
					import { defineApplication } from '@pluxel/host'
					import { ExternalPluginDescriptor } from '@acme/external/control'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: ExternalPluginDescriptor }],
					}))
				`,
			},
			{
				code: `
					import { defineApplication, plugin } from '@pluxel/host'
					import { LocalPlugin } from './local-plugin'
					export default defineApplication(() => ({
						plugins: [plugin(LocalPlugin)],
						externalPlugins: [{ definition: LocalPlugin }],
					}))
				`,
			},
			{
				code: `
					import { defineApplication } from '@pluxel/host'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: 'package:@acme/external#ExternalPlugin' }],
					}))
				`,
			},
			{
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { defineApplication } from '@pluxel/host'
					@Plugin() class InlinePlugin extends BasePlugin {}
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: InlinePlugin }],
					}))
				`,
			},
		],
		invalid: [
			{
				code: `
					import { defineApplication } from '@pluxel/host'
					import { ExternalPlugin } from '@acme/external'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: ExternalPlugin }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import { defineApplication } from '@pluxel/host/embedded'
					import { ExternalPlugin } from '@acme/external'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: ExternalPlugin.definitionAddress() }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import { resolvePluginDefinitionAddress } from '@pluxel/core'
					import { defineApplication } from '@pluxel/host/cloudflare'
					import { ExternalPlugin } from '@acme/external'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: resolvePluginDefinitionAddress(ExternalPlugin) }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import * as host from '@pluxel/host/application'
					import * as ext from '@acme/external'
					export default host.defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ definition: ext.ExternalPlugin }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
		],
	},
)

it('resolves cross-file local PluginPart configuration in plugin-spec-sync', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pluxel-spec-sync-'))
	try {
		writeFileSync(
			join(dir, 'cache-part.ts'),
			`import { PLUXEL_SPEC, PluginPart } from '@pluxel/core'
export class CachePart extends PluginPart {
	static readonly [PLUXEL_SPEC] = { config: CacheConfig }
	config = this.$use.config(CacheConfig)
}
`,
		)
		writeFileSync(
			join(dir, 'plain-part.ts'),
			`import { PluginPart } from '@pluxel/core'
export class PlainPart extends PluginPart {}
`,
		)
		const ownerPath = join(dir, 'owner.ts')
		const missingCode = `import { BasePlugin, Plugin } from '@pluxel/core'
import { CachePart } from './cache-part'
import { PlainPart } from './plain-part'
@Plugin()
export class Owner extends BasePlugin {
	cache = this.$use.part(CachePart)
	plain = this.$use.part(PlainPart)
}
`
		const parsedMissing = parseSync(ownerPath, missingCode, { lang: 'ts', sourceType: 'module' })
		expect(parsedMissing.errors).toEqual([])
		expect(
			lintSource(parsedMissing.program, missingCode, ownerPath).filter(
				({ rule }) => rule === 'plugin-spec-sync',
			),
		).toHaveLength(1)

		const syncedCode = `import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { CachePart } from './cache-part'
import { PlainPart } from './plain-part'
@Plugin()
export class Owner extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { parts: { cache: CachePart } }
	cache = this.$use.part(CachePart)
	plain = this.$use.part(PlainPart)
}
`
		const parsedSynced = parseSync(ownerPath, syncedCode, { lang: 'ts', sourceType: 'module' })
		expect(parsedSynced.errors).toEqual([])
		expect(
			lintSource(parsedSynced.program, syncedCode, ownerPath).filter(
				({ rule }) => rule === 'plugin-spec-sync',
			),
		).toEqual([])
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

it('dispatches rules and collects config facts in one traversal', () => {
	const code = String.raw`
		import { Plugin, PLUXEL_SPEC } from '@pluxel/core'
		import { getLogger } from '@logtape/logtape'
		@Plugin()
		class A {
			static readonly [PLUXEL_SPEC] = { config: schema }
			cfg = this.$us\u0065.config(schema)
			value = this.cfg
		}
	`
	const filename = '/repo/orders/src/a.ts'
	const { program, errors } = parseSync(filename, code, { lang: 'ts' })
	expect(errors).toEqual([])
	let programTraversals = 0
	const keys = {
		...visitorKeys,
		get Program() {
			programTraversals++
			return visitorKeys.Program
		},
	}
	const ast = program as unknown as EstreeNode
	const findings = collectLintFindings(ast, code, filename, keys)
	expect(findings.map((finding) => finding.rule)).toEqual([
		'no-direct-logtape-get-logger',
		'configs-use-no-early-read',
	])
	expect(
		collectLintFindings(ast, code, filename, keys, { logging: false }).map(({ rule }) => rule),
	).toEqual(['configs-use-no-early-read'])
	expect(analyzeConfigDeclarations(ast, keys).fields.map(({ fieldName }) => fieldName)).toEqual([
		'cfg',
	])
	expect(programTraversals).toBe(1)
})

it('preserves UTF-16 ranges and applies filename-specific diagnostics per filename', () => {
	const code = "const label = '中文😀'; import { getLogger } from '@logtape/logtape'"
	const filename = '/repo/packages/orders/a.tsx'
	const { program, errors } = parseSync(filename, code, { lang: 'tsx' })
	expect(errors).toEqual([])
	const findings = lintSource(program, code, filename)
	const start = code.indexOf('getLogger')
	expect(findings).toEqual([
		expect.objectContaining({ rule: 'no-direct-logtape-get-logger', start, end: start + 9 }),
	])
	expect(formatLintDiagnostic(findings[0]!, code, filename)).toContain(
		`${filename}:1:${start + 1} [pluxel/no-direct-logtape-get-logger]`,
	)
	expect(lintSource(program, code, '/repo/packages/core/src/logging/a.tsx')).toEqual([])
})
