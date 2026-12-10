import assert from 'node:assert/strict'
import { Session } from 'node:inspector/promises'
import {
	parseSource,
	parseStandaloneWithLang,
} from '../../packages/rolldown/src/rolldown/plugins/pluginUtils.ts'
import { checkAuthoring } from '../../packages/rolldown/src/workspace/oxlint/authoring.ts'
import {
	pluxelCorrectnessRuleNames,
	pluxelRuleNames,
} from '../../packages/rolldown/src/workspace/oxlint/rule-set.ts'

// One source revision with a violation of each authoring rule.
const code = `
import { BasePlugin, Plugin, PluginPart, definePluginRef } from '@pluxel/core'
import { Provider } from 'providers'
import { getLogger } from '@logtape/logtape'
import type { Required } from 'services'

const optional = definePluginRef<Provider>()
export class MissingMarker extends BasePlugin {}
abstract class Part extends PluginPart {}
@Plugin()
class PrivateField extends BasePlugin { #secret = this.configs.use() }

@Plugin()
export class Orders extends BasePlugin {
  config = this.configs.use(schema)
  early = this.config
  constructor(readonly required: Required) { super() }
  init() {
    this.parts.use(Part)
    this.configs.use(schema)
    logger.error('failed: {error}', { reason: error })
    process.exit(1)
    return this.config ?? {}
  }
}
`

const profiler = new Session()
async function measure(mode, names, expectedParses) {
	const file = '/authoring-demo.ts'
	const { program, error } = parseSource(code, file)
	assert.ok(program, error?.message)
	const reported = new Set(checkAuthoring(program, code, file, mode).map(({ rule }) => rule))
	assert.deepEqual(reported, new Set(names))
	assert.equal(parseStandaloneWithLang(code, file), program)

	const { result } = await profiler.post('Profiler.takePreciseCoverage')
	const parser = result.find(({ url }) => url.endsWith('/oxc-parser/src-js/index.js'))
	const parse = parser?.functions.find(({ functionName }) => functionName === 'parseSync')
	const count = parse?.ranges[0].count ?? 0
	assert.equal(count, expectedParses)
	console.log(`${mode}: ${count} parse, ${reported.size}/${names.length} rules reported`)
}

profiler.connect()
try {
	await profiler.post('Profiler.enable')
	await profiler.post('Profiler.startPreciseCoverage', { callCount: true })
	await measure('all', pluxelRuleNames, 1)
	await measure('correctness', pluxelCorrectnessRuleNames, 0)
} finally {
	profiler.disconnect()
}
