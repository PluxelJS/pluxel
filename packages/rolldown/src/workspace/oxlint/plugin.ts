import { collectAuthoringFindings } from './authoring.ts'
import { authoringRules, pluxelRuleNames, type PluxelRuleName } from './rule-set.ts'
import type { OxPlugin, OxRule } from './types.ts'

export { pluxelFixableRuleNames, pluxelRulePolicy, type PluxelRuleName } from './rule-set.ts'

function adaptRule(name: PluxelRuleName): OxRule {
	return {
		meta: authoringRules[name].meta,
		create(context) {
			return {
				Program(program) {
					const source = context.sourceCode
					for (const { rule, finding, adapt } of collectAuthoringFindings(
						program,
						source.text,
						context.filename,
						'all',
						source.visitorKeys,
					)) {
						if (name !== rule) continue
						const result = adapt?.(finding, source) ?? finding
						if (Array.isArray(result)) {
							for (const diagnostic of result) context.report(diagnostic)
						} else {
							context.report(result)
						}
					}
				},
			}
		},
	}
}

export const pluxelRules = Object.fromEntries(
	pluxelRuleNames.map((name) => [name, adaptRule(name)]),
) as Record<PluxelRuleName, OxRule>

const pluxelOxlintPlugin: OxPlugin = {
	meta: { name: 'pluxel' },
	rules: pluxelRules,
}

export default pluxelOxlintPlugin
