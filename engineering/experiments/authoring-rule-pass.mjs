import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import { parseSource, parseStandaloneWithLang } from '../../packages/rolldown/src/compiler/ast.ts'
import { lintSource } from '../../packages/rolldown/src/lint/checker.ts'
import { pluxelRuleNames } from '../../packages/rolldown/src/lint/lint-groups.ts'
import { pluxelRulePolicy } from '../../packages/rolldown/src/lint/rule-set.ts'

// One source revision with a violation of each authoring rule.
const code = `
import { BasePlugin, Plugin, PluginPart, definePluginRef, type PluginInit } from '@pluxel/core'
import { defineHostApplication } from '@pluxel/host'
import { Provider } from 'providers'
import { ExternalOnly } from './external-only'
import { getLogger } from '@logtape/logtape'
import type { Required } from 'services'

const optional = definePluginRef<Provider>()
export class MissingMarker extends BasePlugin {}
abstract class Part extends PluginPart {}

@Plugin()
export class Orders extends BasePlugin {
  #secret = 1
  config = this.$use.config(schema)
  early = this.config
  constructor(readonly required: Required) { super() }
  init(setup: PluginInit) {
    this.$use.part(Part)
    this.$use.config(schema)
    if (true) setup.optional(optional)
    logger.error('failed: {error}', { reason: error })
    process.exit(1)
    return this.config ?? {}
  }
}

export default defineHostApplication(() => ({
  plugins: [Orders.fork('east')],
  externalPlugins: [{ target: ExternalOnly }],
}))
`

const profiler = new Session()
async function measure(label, lint, names, expectedParses) {
	const file = '/authoring-demo.ts'
	const { program, error } = parseSource(code, file)
	assert.ok(program, error?.message)
	const reported = new Set(lintSource(program, code, file, lint).map(({ rule }) => rule))
	assert.deepEqual(reported, new Set(names))
	assert.equal(parseStandaloneWithLang(code, file), program)

	const { result } = await profiler.post('Profiler.takePreciseCoverage')
	const parser = result.find(({ url }) => url.endsWith('/oxc-parser/src-js/index.js'))
	const parse = parser?.functions.find(({ functionName }) => functionName === 'parseSync')
	const count = parse?.ranges[0].count ?? 0
	assert.equal(count, expectedParses)
	console.log(`${label}: ${count} parse, ${reported.size}/${names.length} rules reported`)
}

profiler.connect()
try {
	await profiler.post('Profiler.enable')
	await profiler.post('Profiler.startPreciseCoverage', { callCount: true })
	assert.equal(pluxelRuleNames.length, 14)
	const mandatory = pluxelRuleNames.filter((name) => pluxelRulePolicy[name].mandatory)
	assert.equal(mandatory.length, 11)
	await measure('default', undefined, pluxelRuleNames, 1)
	await measure('logging disabled', { logging: false }, mandatory, 0)
} finally {
	profiler.disconnect()
}
