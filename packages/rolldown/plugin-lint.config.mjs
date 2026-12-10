import { fileURLToPath } from 'node:url'
import { pluxelFixableRuleNames } from '#oxlint-plugin'

export default {
	lint: {
		categories: { correctness: 'off' },
		jsPlugins: [
			{ name: 'pluxel', specifier: fileURLToPath(import.meta.resolve('#oxlint-plugin')) },
		],
		rules: Object.fromEntries(pluxelFixableRuleNames.map((name) => [`pluxel/${name}`, 'error'])),
	},
}
