import {
	classValueSite,
	configFieldsOf,
	type ConfigIssue,
} from '../../compiler/config-declarations.ts'
import {
	getNodeField,
	getStaticPropertyName,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'

function thisField(node: unknown): string | null {
	const expression = unwrapExpression(node)
	if (!expression || expression.type !== 'MemberExpression') return null
	if (getNodeField(expression, 'object')?.type !== 'ThisExpression') return null
	return getStaticPropertyName(expression.property, Boolean(expression.computed))
}

function configAccessSite(node: EstreeNode, ancestors: readonly EstreeNode[], earlyRead: boolean) {
	const site = classValueSite(node, ancestors)
	if (!site) return undefined
	let start = site.rootIndex
	if (site.member.type === 'MethodDefinition') {
		if (earlyRead && site.member.kind !== 'constructor') return undefined
		const methodBody = getNodeField(site.root, 'body')
		if (!methodBody || ancestors[++start] !== methodBody) return undefined
	} else if (site.member.type !== 'PropertyDefinition') {
		return undefined
	}
	for (let index = start; index < ancestors.length; index++) {
		const enclosing = ancestors[index]!
		if (
			enclosing.type === 'FunctionDeclaration' ||
			(enclosing.type === 'FunctionExpression' && (earlyRead || enclosing !== site.root)) ||
			(enclosing.type === 'ArrowFunctionExpression' && (earlyRead || enclosing !== site.root))
		)
			return undefined
	}
	return site
}

function declarationRule(description: string, ...ids: ConfigIssue['id'][]) {
	return createRule(
		{
			type: 'problem',
			docs: { description },
			messages: Object.fromEntries(ids.map((id) => [id, '{{reason}}'])),
		},
		(context) => ({
			'Program:exit'() {
				for (const issue of context.configIssues)
					if (ids.includes(issue.id))
						report(context, issue.node, issue.id, { reason: issue.message })
			},
		}),
	)
}

const configsUseNoEarlyRead = createRule(
	{
		type: 'problem',
		docs: { description: 'Prevent reading this.$use.config sentinels before runtime injection' },
		messages: {
			earlyRead:
				'`this.{{field}}` comes from `this.$use.config(...)`; do not read it in field initializers or constructors. Read it in `init()` or later methods.',
		},
	},
	(context) => {
		if (!context.hasConfigUse) return {}
		return {
			MemberExpression(node) {
				const field = thisField(node)
				if (!field) return
				const site = configAccessSite(node, context.ancestors, true)
				if (!site) return
				const { names, calls } = configFieldsOf(site.body)
				if (names.has(field) && !calls.has(site.member))
					report(context, node, 'earlyRead', { field })
			},
		}
	},
)

const configsUseNoRedefault = createRule(
	{
		type: 'problem',
		docs: { description: 'Prevent re-defaulting this.$use.config outputs with ?? or ||' },
		fixable: 'code',
		messages: {
			redefault:
				'`this.{{field}}` already comes from schema-normalized config. Do not re-default it with `{{operator}}`.',
		},
	},
	(context) => {
		if (!context.hasConfigUse) return {}
		function inspect(node: EstreeNode) {
			const operator = node.operator
			if (operator !== '??' && operator !== '||' && operator !== '??=' && operator !== '||=') return
			const left = getNodeField(node, 'left')
			const field = thisField(left)
			if (!left || !field) return
			const site = configAccessSite(node, context.ancestors, false)
			if (!site || !configFieldsOf(site.body).names.has(field)) return
			report(
				context,
				node,
				'redefault',
				{ field, operator },
				operator === '??' || operator === '??='
					? (finding, source) => ({
							...finding,
							fix: (fixer) => fixer.replaceText(node, source.getText(left)),
						})
					: undefined,
			)
		}
		return { LogicalExpression: inspect, AssignmentExpression: inspect }
	},
)

export const configsRules: Record<
	| 'configs-use-top-level-class'
	| 'configs-use-no-private-field'
	| 'configs-use-no-early-read'
	| 'configs-use-no-redefault'
	| 'configs-use-single-object-schema',
	SourceLintRule
> = {
	'configs-use-top-level-class': declarationRule(
		'Require extractable Plugin and PluginPart instance fields',
		'topLevel',
	),
	'configs-use-no-private-field': declarationRule(
		'Require an assignable config field',
		'privateField',
	),
	'configs-use-no-early-read': configsUseNoEarlyRead,
	'configs-use-no-redefault': configsUseNoRedefault,
	'configs-use-single-object-schema': declarationRule(
		'Require at most one object schema per declaration',
		'multiple',
		'nonObject',
	),
}
