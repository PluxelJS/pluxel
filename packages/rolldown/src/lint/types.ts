import type { EstreeNode } from '../compiler/ast.ts'

export type DiagnosticData = Record<string, string | number | boolean | bigint | null | undefined>

export type OxRange = [number, number]

export type OxFix = {
	range: OxRange
	text: string
}

export type OxFixer = {
	replaceTextRange(range: OxRange, text: string): OxFix
}

export type OxFixFn = (
	fixer: OxFixer,
) =>
	| OxFix
	| Array<OxFix | null | undefined>
	| IterableIterator<OxFix | null | undefined>
	| null
	| undefined

export type OxSuggestion = {
	desc?: string
	messageId?: string
	data?: DiagnosticData | null
	fix: OxFixFn
}

export type OxDiagnostic = {
	node?: EstreeNode
	message?: string | null
	messageId?: string | null
	loc?:
		| {
				start: { line: number; column: number }
				end?: { line: number; column: number } | null
		  }
		| { line: number; column: number }
	data?: DiagnosticData | null
	fix?: OxFixFn
	suggest?: OxSuggestion[] | null
}

export type OxVisitor = Record<string, ((node: EstreeNode) => void) | undefined>

export type OxRuleMeta = {
	type?: 'problem' | 'suggestion' | 'layout'
	docs?: {
		description?: string
		recommended?: unknown
		url?: string
		[key: string]: unknown
	}
	messages?: Record<string, string>
	fixable?: 'code' | 'whitespace' | null | undefined
	hasSuggestions?: boolean
}

export type OxRuleContext = {
	filename: string
	sourceCode: {
		readonly text: string
		visitorKeys: Readonly<Record<string, readonly string[]>>
	}
	report(diagnostic: OxDiagnostic): void
}

export interface OxRule {
	meta: OxRuleMeta
	create(context: OxRuleContext): OxVisitor
}

export interface OxPlugin {
	meta: {
		name: string
	}
	rules: Record<string, OxRule>
}
