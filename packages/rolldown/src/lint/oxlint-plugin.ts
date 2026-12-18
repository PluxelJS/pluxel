import type { EstreeNode } from '../compiler/ast.ts'
import { checkSelectedRules } from './checker.ts'
import { pluxelRuleNames, type PluxelRuleName } from './lint-groups.ts'
import { lintRules } from './rule-set.ts'
import type { Finding, TextEdit } from './shared/rule.ts'
import type { OxDiagnostic, OxFixer, OxPlugin, OxRule } from './types.ts'

function applyToOxFixer(fixer: OxFixer, edits: readonly TextEdit[]) {
	return edits.map((edit) => fixer.replaceTextRange([edit.start, edit.end], edit.text))
}

type FileRules = { active: Set<PluxelRuleName>; findings?: Map<PluxelRuleName, Finding[]> }
const files = new WeakMap<EstreeNode, FileRules>()

function adaptRule(name: PluxelRuleName): OxRule {
	return {
		meta: lintRules[name].meta,
		create(context) {
			return {
				Program(program) {
					let file = files.get(program)
					if (!file) {
						file = { active: new Set() }
						files.set(program, file)
					}
					file.active.add(name)
				},
				// Every enabled rule has entered Program before the first exit.
				'Program:exit'(program) {
					const file = files.get(program)!
					if (!file.findings) {
						const source = context.sourceCode
						file.findings = new Map()
						for (const { rule, finding } of checkSelectedRules(
							program,
							source.text,
							context.filename.replaceAll('\\', '/'),
							source.visitorKeys,
							pluxelRuleNames.filter((id) => file.active.has(id)),
						)) {
							const bucket = file.findings.get(rule)
							if (bucket) bucket.push(finding)
							else file.findings.set(rule, [finding])
						}
					}
					for (const finding of file.findings.get(name) ?? []) {
						const diagnostic: OxDiagnostic = {
							node: finding.node,
							messageId: finding.messageId,
						}
						if (finding.data) diagnostic.data = finding.data
						if (finding.edits && finding.edits.length > 0) {
							const edits = finding.edits
							diagnostic.fix = (fixer) => applyToOxFixer(fixer, edits)
						}
						if (finding.suggestions && finding.suggestions.length > 0) {
							diagnostic.suggest = finding.suggestions.map((suggestion) => {
								const entry: NonNullable<OxDiagnostic['suggest']>[number] = {
									messageId: suggestion.messageId,
									fix: (fixer) => applyToOxFixer(fixer, suggestion.edits),
								}
								if (suggestion.data) entry.data = suggestion.data
								return entry
							})
						}
						context.report(diagnostic)
					}
					file.active.delete(name)
					if (file.active.size === 0) files.delete(program)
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
