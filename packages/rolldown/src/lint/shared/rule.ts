import type { EstreeNode } from '../../compiler/ast.ts'
import type { ConfigIssue } from '../../compiler/config-declarations.ts'
import type { indexModule } from '../../compiler/plugin-ast.ts'
import type {
	DiagnosticData,
	OxDiagnostic,
	OxRuleContext,
	OxRuleMeta,
	OxVisitor,
} from '../types.ts'

export interface Finding {
	node: EstreeNode
	messageId: string
	data?: DiagnosticData
}

export type AdaptFinding = (
	finding: Finding,
	source: OxRuleContext['sourceCode'],
) => OxDiagnostic | OxDiagnostic[]

export interface SourceLintRuleContext {
	filename: string
	program: EstreeNode
	module: ReturnType<typeof indexModule>
	ancestors: readonly EstreeNode[]
	configIssues: readonly ConfigIssue[]
	hasConfigUse: boolean
	report(finding: Finding, adapt?: AdaptFinding): void
}

export interface SourceLintRule {
	meta: OxRuleMeta
	create(context: SourceLintRuleContext): OxVisitor
}

export function createRule(
	meta: OxRuleMeta,
	create: (context: SourceLintRuleContext) => OxVisitor,
): SourceLintRule {
	return { meta, create }
}

export function report(
	context: SourceLintRuleContext,
	node: EstreeNode,
	messageId: string,
	data?: DiagnosticData,
	adapt?: AdaptFinding,
): void {
	context.report({ node, messageId, data }, adapt)
}
