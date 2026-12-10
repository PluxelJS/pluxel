import { configsRules } from './rules/configs.ts'
import { importsRules } from './rules/imports.ts'
import { loggingRules } from './rules/logging.ts'
import { pluginsRules } from './rules/plugins.ts'
import { pluginPartsRules } from './rules/plugin-parts.ts'

export const authoringRules = {
	...loggingRules,
	...configsRules,
	...importsRules,
	...pluginsRules,
	...pluginPartsRules,
}

export type PluxelRuleName = keyof typeof authoringRules
type PluxelRuleCategory = 'correctness' | 'logging'
type PluxelRuleRemediation = 'fix' | 'suggestion' | 'diagnostic'

export const pluxelRuleNames = Object.keys(authoringRules) as PluxelRuleName[]
const loggingRuleNames = new Set([...Object.keys(loggingRules), ...Object.keys(importsRules)])

export const pluxelRulePolicy = Object.fromEntries(
	pluxelRuleNames.map((name) => {
		const { meta } = authoringRules[name]
		return [
			name,
			{
				category: loggingRuleNames.has(name) ? 'logging' : 'correctness',
				remediation: meta.fixable ? 'fix' : meta.hasSuggestions ? 'suggestion' : 'diagnostic',
			},
		]
	}),
) as Record<PluxelRuleName, { category: PluxelRuleCategory; remediation: PluxelRuleRemediation }>

export const pluxelCorrectnessRuleNames = pluxelRuleNames.filter(
	(name) => pluxelRulePolicy[name].category === 'correctness',
)

export const pluxelFixableRuleNames = pluxelRuleNames.filter(
	(name) => pluxelRulePolicy[name].remediation === 'fix',
)
