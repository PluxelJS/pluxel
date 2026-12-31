import type { EstreeNode, VisitorKeys } from '../../compiler/ast.ts'
import type { ConfigIssue } from '../../compiler/config-declarations.ts'
import { pluginDeclarationPackages, type ModuleBindings } from '../../compiler/plugin-ast.ts'
import type { DiagnosticData, OxRuleMeta, OxVisitor } from '../types.ts'

export type TextEdit = Readonly<{
	start: number
	end: number
	text: string
}>

export type FindingSuggestion = Readonly<{
	messageId: string
	data?: DiagnosticData
	edits: readonly TextEdit[]
}>

export interface Finding {
	node: EstreeNode
	messageId: string
	data?: DiagnosticData
	/** Deterministic UTF-16 text edits applied by both native `pluxel lint --fix` and Oxlint `--fix`. */
	edits?: readonly TextEdit[]
	suggestions?: readonly FindingSuggestion[]
}

export interface SourceLintRuleContext {
	filename: string
	code: string
	program: EstreeNode
	keys: VisitorKeys
	module: ModuleBindings
	ancestors: readonly EstreeNode[]
	configIssues: readonly ConfigIssue[]
	hasConfigUse: boolean
	report(finding: Finding): void
}

export type SourceHintAtom = string | RegExp
export type SourceHint = SourceHintAtom | readonly SourceHintAtom[]

export interface SourceLintRule {
	meta: OxRuleMeta
	/**
	 * Sound prefilter clauses used by `mayTriggerSourceLint` (OR across clauses; AND within an array clause).
	 * Any file containing `\` always bypasses the prefilter.
	 */
	hints: readonly SourceHint[]
	appliesToModule?: (module: ModuleBindings) => boolean
	create(context: SourceLintRuleContext): OxVisitor
}

export function createRule(
	meta: OxRuleMeta,
	hints: readonly SourceHint[],
	create: (context: SourceLintRuleContext) => OxVisitor,
	appliesToModule?: SourceLintRule['appliesToModule'],
): SourceLintRule {
	return { meta, hints, create, appliesToModule }
}

export function report(
	context: SourceLintRuleContext,
	node: EstreeNode,
	messageId: string,
	data?: DiagnosticData,
	extra?: Readonly<{
		edits?: readonly TextEdit[]
		suggestions?: readonly FindingSuggestion[]
	}>,
): void {
	context.report({
		node,
		messageId,
		...(data ? { data } : {}),
		...(extra?.edits ? { edits: extra.edits } : {}),
		...(extra?.suggestions ? { suggestions: extra.suggestions } : {}),
	})
}

export function importsPluginClasses(module: ModuleBindings): boolean {
	for (const binding of module.imports.values()) {
		if (binding.typeOnly || !pluginDeclarationPackages.has(binding.source)) continue
		if (
			binding.namespace ||
			binding.imported === 'Plugin' ||
			binding.imported === 'BasePlugin' ||
			binding.imported === 'PluginPart'
		)
			return true
	}
	return false
}

export function lineIndentAt(text: string, offset: number): string {
	const lineStart = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1
	return text.slice(lineStart, offset).match(/^[ \t]*/)?.[0] ?? ''
}
