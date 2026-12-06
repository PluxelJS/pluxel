import { fileURLToPath } from 'node:url'
import {
	createPluxelJsPluginEntry,
	pluxelOxlintIgnorePatterns,
	pluxelRules,
	prefixPluxelRuleSet,
} from '@pluxel/rolldown/oxlint'

export default {
	lint: {
		categories: { correctness: 'off' },
		jsPlugins: [
			createPluxelJsPluginEntry(fileURLToPath(import.meta.resolve('@pluxel/rolldown/oxlint'))),
		],
		rules: prefixPluxelRuleSet(pluxelRules),
		ignorePatterns: [
			...pluxelOxlintIgnorePatterns,
			'**/*.d.{ts,cts,mts}',
			'**/.pluxel/**',
			'**/coverage/**',
		],
	},
}
