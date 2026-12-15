import { visitorKeys, type Program } from 'oxc-parser'
import { visitAst, type EstreeNode, type VisitorKeys } from '../compiler/ast.ts'
import { collectConfigDeclarations, mayUseConfigs } from '../compiler/config-declarations.ts'
import { indexModule } from '../compiler/plugin-ast.ts'
import {
	configurableLintGroups,
	isLintRuleEnabled,
	lintRules,
	pluxelRuleNames,
	type PluxelLintGroups,
	type PluxelRuleName,
} from './rule-set.ts'
import type { AdaptFinding, Finding } from './shared/rule.ts'

type RuleFinding = {
	rule: PluxelRuleName
	finding: Finding
	adapt?: AdaptFinding
}

export interface SourceLintDiagnostic {
	rule: PluxelRuleName
	message: string
	/** UTF-16 offsets in the parsed source version. */
	start: number
	end: number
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
	const disabledGroups = configurableLintGroups.filter((group) => lint[group] === false).join(',')
	const cached = analysis.findingsByGroups.get(disabledGroups)
	if (cached) return cached
	const fullFindings = analysis.findingsByGroups.get('')
	if (fullFindings) {
		const findings = fullFindings.filter(({ rule }) => isLintRuleEnabled(rule, lint))
		analysis.findingsByGroups.set(disabledGroups, findings)
		return findings
	}

	const findings: RuleFinding[] = []
	const ancestors: EstreeNode[] = []
	const hasConfigUse = mayUseConfigs(code)
	const config = hasConfigUse ? collectConfigDeclarations(program) : undefined
	const context = {
		filename,
		program,
		module: indexModule(program),
		ancestors,
		hasConfigUse,
		configIssues: config?.result.issues ?? [],
	}
	const handlers = new Map<string, Array<(node: EstreeNode) => void>>()
	for (const rule of pluxelRuleNames) {
		if (!isLintRuleEnabled(rule, lint)) continue
		const visitors = lintRules[rule].create({
			...context,
			report(finding, adapt) {
				findings.push({ rule, finding, adapt })
			},
		})
		for (const [type, handler] of Object.entries(visitors)) {
			if (!handler) continue
			const callbacks = handlers.get(type)
			if (callbacks) callbacks.push(handler)
			else handlers.set(type, [handler])
		}
	}
	visitAst(
		program,
		keys,
		ancestors,
		(node) => {
			config?.visit?.(node, ancestors)
			const callbacks = handlers.get(node.type)
			if (callbacks) for (const handler of callbacks) handler(node)
		},
		(node) => {
			if (node !== program) return
			config?.finish?.()
			for (const handler of handlers.get('Program:exit') ?? []) handler(node)
		},
	)
	analysis.findingsByGroups.set(disabledGroups, findings)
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
		const { node } = finding
		const start = node.range?.[0] ?? (typeof node.start === 'number' ? node.start : 0)
		const end = node.range?.[1] ?? (typeof node.end === 'number' ? node.end : start)
		const key = `${rule}:${start}:${end}:${message}`
		if (seen.has(key)) continue
		seen.add(key)
		diagnostics.push({ rule, message, start, end })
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
