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
				import { BasePlugin, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				const Config = v.object({ enabled: v.boolean() })
				@Plugin()
				class PluginA extends BasePlugin {
					declare static readonly $spec: typeof Config
					config = this.$use.config(Config)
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
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { string as scalar } from 'valibot'
				const S = scalar()
				const Alias = S
				@Plugin()
				class PluginA extends BasePlugin {
					config = this.$use.config(Alias)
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
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin({ displayName: 'Auth' })
				export class AuthPlugin extends BasePlugin {
					declare static readonly $spec: typeof AuthConfig
					private readonly config = this.$use.config(AuthConfig)
				}
			`,
		},
		{
			code: `
				import type { StandardSchemaV1 } from '@standard-schema/spec'
				import { BasePlugin, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				@Plugin({ displayName: 'Explicit' })
				export class ExplicitPlugin extends BasePlugin {
					declare static readonly $spec: StandardSchemaV1<{ concurrency: number }>
					private readonly config = this.$use.config(v.object({ concurrency: v.number() }))
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import * as v from 'valibot'
				const WorkerConfig = v.object({ concurrency: v.number() })
				@Plugin({ displayName: 'Generic' })
				export class GenericPlugin extends BasePlugin {
					declare static readonly $spec: v.GenericSchema<{ concurrency: number }>
					private readonly config = this.$use.config(WorkerConfig)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				class PlainPart extends PluginPart {}
				class CachePart extends PluginPart {
					declare static readonly $spec: typeof CacheConfig
					private readonly config = this.$use.config(CacheConfig)
				}
				@Plugin({ displayName: 'Search' })
				export class SearchPlugin extends BasePlugin {
					static readonly forkable = true
					declare static readonly $spec: {
						readonly config: typeof SearchConfig
						readonly parts: { readonly cache: typeof CachePart }
					}
					private readonly config = this.$use.config(SearchConfig)
					private readonly cache = this.$use.part(CachePart)
					private readonly plain = this.$use.part(PlainPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class ForkOnly extends BasePlugin {
					static readonly forkable = true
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
				import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'
				import * as v from 'valibot'
				class LocalTestPart extends PluginPart {
					readonly config = this.$use.config(v.object({ ttl: v.number() }))
				}
				@Plugin()
				class LocalTestPlugin extends BasePlugin {
					readonly config = this.$use.config(v.object({ port: v.number() }))
					readonly part = this.$use.part(LocalTestPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { ExternalPart } from '@acme/parts'
				@Plugin()
				export class Owner extends BasePlugin {
					readonly ext = this.$use.part(ExternalPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				import { ExternalPart } from '@acme/parts'
				@Plugin()
				export class OwnerWithExternalSpec extends BasePlugin {
					declare static readonly $spec: { readonly parts: { readonly ext: typeof ExternalPart } }
					readonly ext = this.$use.part(ExternalPart)
				}
			`,
		},
		{
			code: `
				import { BasePlugin, Plugin } from '@pluxel/core'
				@Plugin()
				export class AuthPlugin extends BasePlugin {
					declare static readonly $spec: typeof AuthConfig
					private readonly config = this.$use.config(AuthConfig)
				}
				export type AuthSpec = typeof AuthPlugin.$spec
				export type AuthSpecIndexed = (typeof AuthPlugin)['$spec']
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
		// Case 1a: missing $spec on exported plugin -> shorthand typeof Schema
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\tprivate readonly config = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class AuthPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: typeof AuthConfig',
				'\tprivate readonly config = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingSpec' }],
		},
		// Case 1b: missing $spec on exported plugin + same-file configured part
		{
			code: [
				"import * as core from '@pluxel/core'",
				'class CachePart extends core.PluginPart {',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@core.Plugin()',
				'export class Owner extends core.BasePlugin {',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			output: [
				"import * as core from '@pluxel/core'",
				'class CachePart extends core.PluginPart {',
				'\tdeclare static readonly $spec: typeof CacheConfig',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@core.Plugin()',
				'export class Owner extends core.BasePlugin {',
				'\tdeclare static readonly $spec: { readonly parts: { readonly cache: typeof CachePart } }',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'missingSpec' }, { messageId: 'missingSpec' }],
		},
		// Case 1c: inline schema on exported plugin without $spec -> diagnostic only (no invalid typeof autofix)
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				"import * as v from 'valibot'",
				'@Plugin()',
				'export class WorkerPlugin extends BasePlugin {',
				'\tprivate readonly config = this.$use.config(v.object({ concurrency: v.number() }))',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'missingSpec' }],
		},
		// Case 2: out-of-sync config & parts (adds configured part, drops stale unmounted part, syncs config)
		{
			code: [
				"import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'",
				'class PlainPart extends PluginPart {}',
				'class CachePart extends PluginPart {',
				'\tdeclare static readonly $spec: typeof CacheConfig',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: { readonly config: typeof OldConfig; readonly parts: { readonly stale: typeof OldPart } }',
				'\tconfig = this.$use.config(NewConfig)',
				'\tcache = this.$use.part(CachePart)',
				'\tplain = this.$use.part(PlainPart)',
				'}',
			].join('\n'),
			output: [
				"import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'",
				'class PlainPart extends PluginPart {}',
				'class CachePart extends PluginPart {',
				'\tdeclare static readonly $spec: typeof CacheConfig',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: { readonly config: typeof NewConfig; readonly parts: { readonly cache: typeof CachePart } }',
				'\tconfig = this.$use.config(NewConfig)',
				'\tcache = this.$use.part(CachePart)',
				'\tplain = this.$use.part(PlainPart)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'outOfSync' }],
		},
		// Case 3: preserves explicit schema annotation when adding missing configured part
		{
			code: [
				"import type { StandardSchemaV1 } from '@standard-schema/spec'",
				"import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'",
				'class CachePart extends PluginPart {',
				'\tdeclare static readonly $spec: typeof CacheConfig',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: StandardSchemaV1<{ limit: number }>',
				'\tconfig = this.$use.config(SearchConfig)',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			output: [
				"import type { StandardSchemaV1 } from '@standard-schema/spec'",
				"import { BasePlugin, Plugin, PluginPart } from '@pluxel/core'",
				'class CachePart extends PluginPart {',
				'\tdeclare static readonly $spec: typeof CacheConfig',
				'\tconfig = this.$use.config(CacheConfig)',
				'}',
				'@Plugin()',
				'export class SearchPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: { readonly config: StandardSchemaV1<{ limit: number }>; readonly parts: { readonly cache: typeof CachePart } }',
				'\tconfig = this.$use.config(SearchConfig)',
				'\tcache = this.$use.part(CachePart)',
				'}',
			].join('\n'),
			errors: [{ messageId: 'outOfSync' }],
		},
		// Case 4: empty $spec cleanup
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class CounterPlugin extends BasePlugin {',
				'\tdeclare static readonly $spec: {}',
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
		// Case 5: runtime static readonly $spec = ... -> rejected
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class RuntimeSpec extends BasePlugin {',
				'\tstatic readonly $spec = { config: AuthConfig }',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'runtimeSpec' }],
		},
		// Case 6: missing static / readonly modifier -> rejected
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class BadModifier extends BasePlugin {',
				'\tdeclare static $spec: typeof AuthConfig',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'invalidModifier' }],
		},
		// Case 7: runtime value reads Class.$spec / Class['$spec'] -> rejected
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class Reader extends BasePlugin {',
				'\tdeclare static readonly $spec: typeof AuthConfig',
				'\tconfig = this.$use.config(AuthConfig)',
				'}',
				'const leak = Reader.$spec',
				'const leak2 = Reader["$spec"]',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'runtimeRead' }, { messageId: 'runtimeRead' }],
		},
		// Case 8: invalid object shape (e.g. forkable inside $spec) -> rejected
		{
			code: [
				"import { BasePlugin, Plugin } from '@pluxel/core'",
				'@Plugin()',
				'export class BadShape extends BasePlugin {',
				'\tdeclare static readonly $spec: { readonly forkable: true }',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'invalidShape' }],
		},
		// Case 9: abstract class with $spec -> diagnostic only
		{
			code: [
				"import { BasePlugin } from '@pluxel/core'",
				'export abstract class Cap extends BasePlugin {',
				'\tdeclare static readonly $spec: typeof AuthConfig',
				'}',
			].join('\n'),
			output: null,
			errors: [{ messageId: 'abstractSpec' }],
		},
		// Case 10: non-plugin/non-part class with $spec -> diagnostic only
		{
			code: [
				'export class Plain {',
				'\tdeclare static readonly $spec: typeof AuthConfig',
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
					import { defineHostApplication } from '@pluxel/host'
					import type { ExternalPlugin } from '@acme/external'
					const ExternalRef = definePluginRef<ExternalPlugin>()
					export default defineHostApplication(() => ({
						plugins: [],
						externalPlugins: [
							{ target: ExternalRef.nodeAddress() },
							{ target: ExternalRef.nodeAddress('east') },
						],
					}))
				`,
			},
			{
				code: `
					import { defineHostApplication } from '@pluxel/host'
					import { ExternalPluginDescriptor } from '@acme/external/control'
					export default defineHostApplication(() => ({
						plugins: [],
						externalPlugins: [
							{ target: ExternalPluginDescriptor },
							{ target: ExternalPluginDescriptor.fork('east') },
						],
					}))
				`,
			},
			{
				code: `
					import { defineHostApplication } from '@pluxel/host'
					import { LocalPlugin } from './local-plugin'
					const app = defineHostApplication(() => ({
						plugins: [LocalPlugin],
						externalPlugins: [{ target: LocalPlugin.fork('east') }],
					}))
					export default app
				`,
			},
			{
				code: `
					import { defineApplication, plugin } from '@pluxel/host/application'
					import { LocalPlugin } from './local-plugin'
					export default defineApplication(() => {
						const east = LocalPlugin.fork('east')
						return {
							plugins: [LocalPlugin, plugin(east)],
							externalPlugins: [{ target: east }],
						}
					})
				`,
			},
			{
				code: `
					import { BasePlugin, Plugin } from '@pluxel/core'
					import { defineHostApplication } from '@pluxel/host'
					@Plugin() class InlinePlugin extends BasePlugin {}
					export default defineHostApplication(() => ({
						plugins: [],
						externalPlugins: [{ target: InlinePlugin }],
					}))
				`,
			},
		],
		invalid: [
			{
				code: `
					import { defineHostApplication } from '@pluxel/host'
					import { ExternalPlugin } from '@acme/external'
					export default defineHostApplication(() => ({
						plugins: [],
						externalPlugins: [{ target: ExternalPlugin }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import { defineHostApplication } from '@pluxel/host'
					import { ExternalPlugin } from '@acme/external'
					const app = defineHostApplication(() => ({
						plugins: [],
						externalPlugins: [{ target: ExternalPlugin.fork('east') }],
					}))
					export default app
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import { defineApplication } from '@pluxel/host/embedded'
					import { ExternalPlugin } from '@acme/external'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ target: ExternalPlugin.nodeAddress() }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
			{
				code: `
					import { resolvePluginNodeAddress } from '@pluxel/core'
					import { defineApplication } from '@pluxel/host/cloudflare'
					import { ExternalPlugin } from '@acme/external'
					export default defineApplication(() => ({
						plugins: [],
						externalPlugins: [{ target: resolvePluginNodeAddress(ExternalPlugin) }],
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
						externalPlugins: [{ target: ext.ExternalPlugin }],
					}))
				`,
				errors: [{ messageId: 'unregisteredValueImport' }],
			},
		],
	},
)

it('dispatches rules and collects config facts in one traversal', () => {
	const code = String.raw`
		import { Plugin } from '@pluxel/core'
		import { getLogger } from '@logtape/logtape'
		@Plugin()
		class A {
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
