import { visitorKeys, type Program } from 'oxc-parser'
import { nodeSpan, visitAst, type EstreeNode, type VisitorKeys } from '../compiler/ast.ts'
import { collectConfigDeclarations, mayUseConfigs } from '../compiler/config-declarations.ts'
import { indexModule } from '../compiler/plugin-ast.ts'
import {
	CONFIGURABLE_LINT_GROUPS,
	isLintRuleEnabled,
	pluxelRuleNames,
	type PluxelLintGroups,
	type PluxelRuleName,
} from './lint-groups.ts'
import { lintRules, matchesAnyHint } from './rule-set.ts'
import type { Finding } from './shared/rule.ts'

export type RuleFinding = Readonly<{
	rule: PluxelRuleName
	finding: Finding
}>

export interface SourceLintDiagnostic {
	rule: PluxelRuleName
	message: string
	/** UTF-16 offsets in the parsed source version. */
	start: number
	end: number
	/** Whether this finding carries a deterministic autofix edit. */
	fixable?: boolean
}

type Analysis = {
	filename: string
	findingsByGroups: Map<string, readonly RuleFinding[]>
}

const analyses = new WeakMap<EstreeNode, Analysis>()

/** Dispatch selected rules over a single immutable Program. Oxlint also consumes these findings. */
export function collectLintFindings(
	program: EstreeNode,
	code: string,
	filename: string,
	keys: VisitorKeys,
	lint: PluxelLintGroups = {},
): readonly RuleFinding[] {
	filename = String(filename).replaceAll('\\', '/')
	let analysis = analyses.get(program)
	if (!analysis || analysis.filename !== filename) {
		analysis = { filename, findingsByGroups: new Map() }
		analyses.set(program, analysis)
	}
	const disabledGroups = CONFIGURABLE_LINT_GROUPS.filter((group) => lint[group] === false).join(',')
	const cached = analysis.findingsByGroups.get(disabledGroups)
	if (cached) return cached
	const fullFindings = analysis.findingsByGroups.get('')
	if (fullFindings) {
		const findings = fullFindings.filter(({ rule }) => isLintRuleEnabled(rule, lint))
		analysis.findingsByGroups.set(disabledGroups, findings)
		return findings
	}

	const findings = checkSelectedRules(
		program,
		code,
		filename,
		keys,
		pluxelRuleNames.filter((rule) => isLintRuleEnabled(rule, lint)),
	)
	analysis.findingsByGroups.set(disabledGroups, findings)
	return findings
}

/** Text can rule out candidates only when escape sequences cannot hide a trigger. */
export function checkSelectedRules(
	program: EstreeNode,
	code: string,
	filename: string,
	keys: VisitorKeys,
	selected: readonly PluxelRuleName[],
): readonly RuleFinding[] {
	const escaped = code.includes('\\')
	const rules = selected.filter((name) => {
		const rule = lintRules[name]
		return (
			(escaped || matchesAnyHint(code, rule.hints)) &&
			(!rule.appliesToModule || rule.appliesToModule(indexModule(program)))
		)
	})
	return rules.length > 0 ? runSourceRules(program, code, filename, keys, rules) : []
}

/** Execute exactly these rules. The unfiltered path also serves as the oracle for prefilter tests. */
export function runSourceRules(
	program: EstreeNode,
	code: string,
	filename: string,
	keys: VisitorKeys,
	rules: readonly PluxelRuleName[],
): readonly RuleFinding[] {
	const findings: RuleFinding[] = []
	const ancestors: EstreeNode[] = []
	const hasConfigUse = mayUseConfigs(code)
	const config =
		hasConfigUse && rules.includes('plugin-use-contract')
			? collectConfigDeclarations(program)
			: undefined
	const context = {
		filename,
		code,
		program,
		keys,
		module: indexModule(program),
		ancestors,
		hasConfigUse,
		configIssues: config?.result.issues ?? [],
	}
	let needsTraversal = Boolean(config?.visit)
	const handlers = new Map<string, Array<(node: EstreeNode) => void>>()
	for (const rule of rules) {
		const visitors = lintRules[rule].create({
			...context,
			report(finding) {
				findings.push({ rule, finding })
			},
		})
		for (const [type, handler] of Object.entries(visitors)) {
			if (!handler) continue
			if (type !== 'Program' && type !== 'Program:exit') needsTraversal = true
			const callbacks = handlers.get(type)
			if (callbacks) callbacks.push(handler)
			else handlers.set(type, [handler])
		}
	}
	const enter = (node: EstreeNode) => {
		config?.visit?.(node, ancestors)
		const callbacks = handlers.get(node.type)
		if (callbacks) for (const handler of callbacks) handler(node)
	}
	if (needsTraversal) {
		visitAst(program, keys, ancestors, enter)
	} else enter(program)
	config?.finish?.()
	for (const handler of handlers.get('Program:exit') ?? []) handler(program)
	return findings
}

export function lintSource(
	program: EstreeNode | Program,
	code: string,
	filename: string,
	lint?: PluxelLintGroups,
): SourceLintDiagnostic[] {
	const seen = new Set<string>()
	const diagnostics: SourceLintDiagnostic[] = []
	for (const { rule, finding } of collectLintFindings(
		program as EstreeNode,
		code,
		filename,
		visitorKeys,
		lint,
	)) {
		const template = lintRules[rule].meta.messages?.[finding.messageId] ?? finding.messageId
		const message = template.replaceAll(/\{\{(\w+)\}\}/g, (_, key: string) =>
			String(finding.data?.[key] ?? ''),
		)
		const [start, end] = nodeSpan(finding.node)
		const key = `${rule}:${start}:${end}:${message}`
		if (seen.has(key)) continue
		seen.add(key)
		diagnostics.push({
			rule,
			message,
			start,
			end,
			...(finding.edits && finding.edits.length > 0 ? { fixable: true } : {}),
		})
	}
	return diagnostics.sort(
		(a, b) => a.start - b.start || a.end - b.end || a.rule.localeCompare(b.rule),
	)
}

export function sourceLocation(code: string, index: number): { line: number; column: number } {
	const lines = code.slice(0, index).split(/\r\n|[\r\n\u2028\u2029]/u)
	return { line: lines.length, column: lines.at(-1)!.length }
}

export function formatLintDiagnostic(
	diagnostic: SourceLintDiagnostic,
	code: string,
	filename: string,
): string {
	const { line, column } = sourceLocation(code, diagnostic.start)
	return `${filename}:${line}:${column + 1} [pluxel/${diagnostic.rule}] ${diagnostic.message}`
}
