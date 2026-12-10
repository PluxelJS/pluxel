import { visitorKeys, type Program } from 'oxc-parser'
import { collectConfigDeclarations, mayUseConfigs } from '../../config-declarations.ts'
import { indexAuthoringModule } from '../../plugin-authoring.ts'
import {
	authoringRules,
	pluxelCorrectnessRuleNames,
	pluxelRuleNames,
	pluxelRulePolicy,
	type PluxelRuleName,
} from './rule-set.ts'
import { normalizeFilename, visitAst, type VisitorKeys } from './shared/ast.ts'
import type { AdaptFinding, Finding } from './shared/rule.ts'
import type { OxNode } from './types.ts'

type Mode = 'all' | 'correctness'

type RuleFinding = {
	rule: PluxelRuleName
	finding: Finding
	adapt?: AdaptFinding
}

export interface AuthoringDiagnostic {
	rule: PluxelRuleName
	message: string
	/** UTF-16 offsets in the parsed source version. */
	start: number
	end: number
}

type Analysis = {
	filename: string
	all?: readonly RuleFinding[]
	correctness?: readonly RuleFinding[]
}

const analyses = new WeakMap<OxNode, Analysis>()

/** Dispatch selected rules over a single immutable Program. Oxlint also consumes these findings. */
export function collectAuthoringFindings(
	program: OxNode,
	code: string,
	filename: string,
	mode: Mode,
	keys: VisitorKeys,
): readonly RuleFinding[] {
	filename = normalizeFilename(filename)
	let analysis = analyses.get(program)
	if (!analysis || analysis.filename !== filename) {
		analysis = { filename }
		analyses.set(program, analysis)
	}
	const cached = analysis[mode]
	if (cached) return cached
	if (mode === 'correctness' && analysis.all) {
		analysis.correctness = analysis.all.filter(
			({ rule }) => pluxelRulePolicy[rule].category === 'correctness',
		)
		return analysis.correctness
	}

	const findings: RuleFinding[] = []
	const ancestors: OxNode[] = []
	const hasConfigUse = mayUseConfigs(code)
	const config = hasConfigUse ? collectConfigDeclarations(program) : undefined
	const context = {
		filename,
		program,
		module: indexAuthoringModule(program),
		ancestors,
		hasConfigUse,
		configIssues: config?.result.issues ?? [],
	}
	const handlers = new Map<string, Array<(node: OxNode) => void>>()
	for (const rule of mode === 'all' ? pluxelRuleNames : pluxelCorrectnessRuleNames) {
		const visitors = authoringRules[rule].create({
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
	analysis[mode] = findings
	return findings
}

export function checkAuthoring(
	program: OxNode | Program,
	code: string,
	filename: string,
	mode: Mode,
): AuthoringDiagnostic[] {
	const seen = new Set<string>()
	const diagnostics: AuthoringDiagnostic[] = []
	for (const { rule, finding } of collectAuthoringFindings(
		program as OxNode,
		code,
		filename,
		mode,
		visitorKeys,
	)) {
		const template = authoringRules[rule].meta.messages?.[finding.messageId] ?? finding.messageId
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

export function authoringLocation(code: string, index: number) {
	const lines = code.slice(0, index).split(/\r\n|[\r\n\u2028\u2029]/u)
	return { line: lines.length, column: lines.at(-1)!.length }
}

export function formatAuthoringDiagnostic(
	diagnostic: AuthoringDiagnostic,
	code: string,
	filename: string,
): string {
	const { line, column } = authoringLocation(code, diagnostic.start)
	return `${filename}:${line}:${column + 1} [pluxel/${diagnostic.rule}] ${diagnostic.message}`
}
