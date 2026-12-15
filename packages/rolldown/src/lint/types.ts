import type { EstreeNode } from '../compiler/ast.ts'

export type DiagnosticData = Record<string, string | number | boolean | bigint | null | undefined>

export type OxRange = [number, number]

export type OxFix = {
	range: OxRange
	text: string
}

export type OxFixer = {
	insertTextBefore(nodeOrToken: EstreeNode, text: string): OxFix
	insertTextBeforeRange(range: OxRange, text: string): OxFix
	insertTextAfter(nodeOrToken: EstreeNode, text: string): OxFix
	insertTextAfterRange(range: OxRange, text: string): OxFix
	remove(nodeOrToken: EstreeNode): OxFix
	removeRange(range: OxRange): OxFix
	replaceText(nodeOrToken: EstreeNode, text: string): OxFix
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
	id: string
	filename: string
	physicalFilename: string
	cwd: string
	options: readonly unknown[]
	sourceCode: {
		readonly text: string
		getAncestors(node: EstreeNode): EstreeNode[]
		getDeclaredVariables(node: EstreeNode): { references: { identifier: EstreeNode }[] }[]
		getScope(node: EstreeNode): {
			set: ReadonlyMap<string, unknown>
			through: { identifier: EstreeNode }[]
		}
		getFirstToken(node: EstreeNode): (EstreeNode & { range: OxRange }) | null
		getText(
			node?: EstreeNode | null,
			beforeCount?: number | null,
			afterCount?: number | null,
		): string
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
