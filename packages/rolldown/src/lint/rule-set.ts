import {
	isLintRuleEnabled,
	pluxelRuleNames,
	ruleCategories,
	type PluxelLintGroups,
	type PluxelRuleName,
} from './lint-groups.ts'
import { applicationRules } from './rules/application.ts'
import { loggingRules } from './rules/logging.ts'
import { pluginDeclarationRules } from './rules/plugin-declarations.ts'
import { pluginRuntimeRules } from './rules/plugin-runtime.ts'
import { pluginSpecSyncRules } from './rules/plugin-spec-sync.ts'
import type { SourceHint, SourceHintAtom, SourceLintRule } from './shared/rule.ts'

export const lintRules: Record<PluxelRuleName, SourceLintRule> = {
	...pluginDeclarationRules,
	...pluginSpecSyncRules,
	...pluginRuntimeRules,
	...applicationRules,
	...loggingRules,
}

type RulePolicy = Readonly<{
	category: (typeof ruleCategories)[PluxelRuleName]
	mandatory: boolean
	remediation: 'fix' | 'suggestion' | 'diagnostic'
}>

export const pluxelRulePolicy = Object.fromEntries(
	pluxelRuleNames.map((name) => {
		const category = ruleCategories[name]
		const { meta } = lintRules[name]
		return [
			name,
			{
				category,
				mandatory: category === 'correctness',
				remediation: meta.fixable ? 'fix' : meta.hasSuggestions ? 'suggestion' : 'diagnostic',
			} satisfies RulePolicy,
		]
	}),
) as Record<PluxelRuleName, RulePolicy>

function matchesHintAtom(code: string, atom: SourceHintAtom): boolean {
	return typeof atom === 'string' ? code.includes(atom) : atom.test(code)
}

export function matchesAnyHint(code: string, hints: readonly SourceHint[]): boolean {
	for (const hint of hints) {
		if (Array.isArray(hint)) {
			if (hint.every((atom) => matchesHintAtom(code, atom))) return true
		} else if (matchesHintAtom(code, hint as SourceHintAtom)) {
			return true
		}
	}
	return false
}

/**
 * Sound zero-false-negative prefilter derived directly from registered rule hints.
 * Any backslash forces a full parse because escapes can spell identifiers or strings.
 */
export function mayTriggerSourceLint(code: string, lint?: PluxelLintGroups): boolean {
	if (code.includes('\\')) return true
	return pluxelRuleNames.some(
		(name) =>
			(!lint || isLintRuleEnabled(name, lint)) && matchesAnyHint(code, lintRules[name].hints),
	)
}
