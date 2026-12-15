import { collectLintFindings } from './checker.ts'
import {
	isLintRuleEnabled,
	lintRules,
	pluxelRuleNames,
	pluxelRulePolicy,
	resolveLintGroups,
	type PluxelRuleName,
} from './rule-set.ts'
import type { OxPlugin, OxRule } from './types.ts'

export function fixableLintRuleNames(input: unknown): PluxelRuleName[] {
	const lint = resolveLintGroups({ lint: input })
	return pluxelRuleNames.filter(
		(rule) => pluxelRulePolicy[rule].remediation === 'fix' && isLintRuleEnabled(rule, lint),
	)
}

function adaptRule(name: PluxelRuleName): OxRule {
	return {
		meta: lintRules[name].meta,
		create(context) {
			return {
				Program(program) {
					const source = context.sourceCode
					for (const { rule, finding, adapt } of collectLintFindings(
						program,
						source.text,
						context.filename,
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
