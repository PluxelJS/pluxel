import type { ConfigIssue } from '../../../config-declarations.ts'
import type { indexAuthoringModule } from '../../../plugin-authoring.ts'
import type {
	DiagnosticData,
	OxDiagnostic,
	OxNode,
	OxRuleContext,
	OxRuleMeta,
	OxVisitor,
} from '../types.ts'

export interface Finding {
	node: OxNode
	messageId: string
	data?: DiagnosticData
}

export type AdaptFinding = (
	finding: Finding,
	source: OxRuleContext['sourceCode'],
) => OxDiagnostic | OxDiagnostic[]

export interface AuthoringRuleContext {
	filename: string
	program: OxNode
	module: ReturnType<typeof indexAuthoringModule>
	ancestors: readonly OxNode[]
	configIssues: readonly ConfigIssue[]
	hasConfigUse: boolean
	report(finding: Finding, adapt?: AdaptFinding): void
}

export interface AuthoringRule {
	meta: OxRuleMeta
	create(context: AuthoringRuleContext): OxVisitor
}

export function createRule(
	meta: OxRuleMeta,
	create: (context: AuthoringRuleContext) => OxVisitor,
): AuthoringRule {
	return { meta, create }
}

export function report(
	context: AuthoringRuleContext,
	node: OxNode,
	messageId: string,
	data?: DiagnosticData,
	adapt?: AdaptFinding,
): void {
	context.report({ node, messageId, data }, adapt)
}
