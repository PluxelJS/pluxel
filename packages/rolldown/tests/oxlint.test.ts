import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, expect, it } from 'vitest'
import { pluxelRulePolicy, pluxelRules, type OxRule } from '../src/workspace/oxlint/index.ts'

RuleTester.describe = describe
RuleTester.it = it

it('advertises the remediation supported by every registered source rule', () => {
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

type TestedRule = Parameters<RuleTester['run']>[1]
type TestedCases = Parameters<RuleTester['run']>[2]

const tester = new RuleTester({
	languageOptions: {
		sourceType: 'module',
		parserOptions: { lang: 'ts' },
	},
})

function runRule(name: string, rule: OxRule, tests: TestedCases) {
	tester.run(name, rule as unknown as TestedRule, tests)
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
		"import { Plugin } from '@pluxel/core'; @Plugin() class P { cfg = this.configs.use(schema) }",
		"import * as c from '@pluxel/core'; class Part extends c.PluginPart { cfg = this['configs'].use(schema) }",
		'class Other { init() { return this.configs.use(schema) } }',
	],
	invalid: [
		...[
			'init() { this.configs.use(schema) }',
			'constructor() { this.configs.use(schema) }',
			'static cfg = this.configs.use(schema)',
			'cfg = () => this.configs.use(schema)',
			'[key] = this.configs.use(schema)',
		].map((member) => ({
			code: `import { Plugin as Mark } from '@pluxel/core'; @Mark() class P { ${member} }`,
			errors: [{ messageId: 'topLevel' }],
		})),
		{
			code: 'function make() { return class { cfg = this.configs.use(schema) } }',
			errors: [{ messageId: 'topLevel' }],
		},
	],
})

runRule('configs-use-no-private-field', pluxelRules['configs-use-no-private-field'], {
	valid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				class PluginA extends BasePlugin {
					#config = this.configs.use(ConfigSchema)
				}
			`,
			errors: [{ messageId: 'privateField' }],
		},
	],
})

runRule('configs-use-no-early-read', pluxelRules['configs-use-no-early-read'], {
	valid: [
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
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
					config = this.configs.use(ConfigSchema)
					ready = this.config
				}
			`,
			errors: [{ messageId: 'earlyRead' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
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
					config = this.configs.use(ConfigSchema)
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
					config = this.configs.use(ConfigSchema)
					override init() {
						return this.config ?? {}
					}
				}
			`,
			output: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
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
					config = this.configs.use(ConfigSchema)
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
					config = this.configs.use(ConfigSchema)
					override init() {
						return (this.config ??= {})
					}
				}
			`,
			output: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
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
				@Plugin({ displayName: 'Plugin P' })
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
			code: `
				@Plugin({ displayName: 'Plugin P' })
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
				@Plugin({ displayName: 'Plugin P' })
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

const optionalImport = "import { Provider as P } from 'providers'"
const optionalSource = `${refImport}\n${optionalImport}\nconst target = ref<P>()`
runRule('plugin-optional-type-import', pluxelRules['plugin-optional-type-import'], {
	valid: [
		optionalSource.replace(optionalImport, "import type { Provider as P } from 'providers'"),
		optionalSource.replace("'@pluxel/core'", "'another-framework'"),
		`${refImport}\nclass P {}; const target = ref<P>()`,
	],
	invalid: [
		{
			code: optionalSource,
			output: optionalSource.replace('import { Provider', 'import type { Provider'),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code:
				optionalSource +
				'; interface Shape extends P {} type Detail = P.Detail; export type { P }; function f(P: number) { return P }',
			output:
				optionalSource.replace('import { Provider', 'import type { Provider') +
				'; interface Shape extends P {} type Detail = P.Detail; export type { P }; function f(P: number) { return P }',
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: optionalSource.replace('Provider as P', 'value, Provider as P'),
			output: optionalSource.replace('Provider as P', 'value, type Provider as P'),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: optionalSource.replace('Provider as P', 'type /*keep*/ T, type Provider as P'),
			output: optionalSource.replace(
				'import { Provider as P',
				'import type { /*keep*/ T, Provider as P',
			),
			errors: [{ messageId: 'typeOnly' }],
		},
		{
			code: optionalSource + '; new P()',
			output: null,
			errors: [{ messageId: 'mixed' }],
		},
		{
			code:
				optionalSource +
				`;\n${markedImport}\n@Plugin() class C extends BasePlugin {constructor(readonly p: P) { super() }}`,
			output: null,
			errors: [{ messageId: 'mixed' }],
		},
		{
			code:
				optionalSource +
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
			{
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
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
				filename: '/repo/packages/core/tests/plugin-a.ts',
				code: `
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
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					readonly cache = this.parts.use(CachePart)
				}
			`,
		},
		{
			code: `
				class LeafPart extends PluginPart {}
				class BranchPart extends PluginPart {
					readonly leaf = this.parts.use(LeafPart)
				}
			`,
		},
	],
	invalid: [
		{
			code: `
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					make() { return this.parts.use(CachePart) }
				}
			`,
			errors: [{ messageId: 'field' }],
		},
		{
			code: `
				class CachePart extends PluginPart {}
				class Helper { readonly cache = this.parts.use(CachePart) }
			`,
			errors: [{ messageId: 'owner' }],
		},
		{
			code: `
				class CachePart extends PluginPart {}
				@Plugin() class Owner extends BasePlugin {
					readonly cache = this.parts.use(makePart())
				}
			`,
			errors: [{ messageId: 'argument' }],
		},
		{
			code: `
				function defineOwner() {
					@Plugin() class Owner extends BasePlugin {
						readonly cache = this.parts.use(CachePart)
					}
				}
			`,
			errors: [{ messageId: 'topLevel' }],
		},
	],
})

runRule('plugin-part-class-contract', pluxelRules['plugin-part-class-contract'], {
	valid: [
		{ code: 'class CachePart extends PluginPart { override init() {} }' },
		{
			code: 'class CachePart extends PluginPart { constructor(readonly cache: CachePlugin) { super() } }',
		},
	],
	invalid: [
		{
			code: 'abstract class CachePart extends PluginPart {}',
			errors: [{ messageId: 'abstract' }],
		},
		{
			code: '@Plugin() class CachePart extends PluginPart {}',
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
			(schema) => `import * as v from 'valibot'; class P { cfg = this.configs.use(${schema}) }`,
		),
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.configs.use(v.object({ enabled: v.boolean() }))
				}
			`,
		},
		{
			code: `
				class PluginA extends BasePlugin {
					config = this.configs.use(ConfigSchema)
				}
			`,
		},
	],
	invalid: [
		{
			code: "import { string as scalar } from 'valibot'; const a = scalar(); const b = a; class P { cfg = this.configs.use(b) }",
			errors: [{ messageId: 'nonObject' }],
		},
		{
			code: `
				class PluginA extends BasePlugin {
					server = this.configs.use(ServerSchema)
					client = this.configs.use(ClientSchema)
				}
			`,
			errors: [{ messageId: 'multiple' }, { messageId: 'multiple' }],
		},
		{
			code: `
				import * as v from 'valibot'
				class PluginA extends BasePlugin {
					config = this.configs.use(v.string())
				}
			`,
			errors: [{ messageId: 'nonObject' }],
		},
	],
})
