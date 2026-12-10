import { fileURLToPath } from 'node:url'
import { fixableLintRuleNames } from '#oxlint-plugin'

const rules = fixableLintRuleNames(JSON.parse(process.env.PLUXEL_SOURCE_FIXER_LINT ?? '{}'))

export default {
	lint: {
		categories: { correctness: 'off' },
		jsPlugins: [
			{ name: 'pluxel', specifier: fileURLToPath(import.meta.resolve('#oxlint-plugin')) },
		],
		rules: Object.fromEntries(rules.map((name) => [`pluxel/${name}`, 'error'])),
	},
}
