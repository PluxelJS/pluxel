import {
	analyzeConfigDeclarations,
	configUse,
	mayUseConfigs,
} from '../../../config-declarations.ts'
import {
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	unwrapExpression,
	walkNode,
} from '../shared/ast.ts'
import { createRule, report } from '../shared/rule.ts'
import type { OxNode, OxRule } from '../types.ts'

function isThisFieldAccess(node: unknown, fieldNames: ReadonlySet<string>): string | null {
	const expression = unwrapExpression(node)
	if (!expression || expression.type !== 'MemberExpression') return null
	const targetObject = getNodeField(expression, 'object')
	if (targetObject?.type !== 'ThisExpression') return null
	const name = getStaticPropertyName(expression.property, Boolean(expression.computed))
	if (!name || !fieldNames.has(name)) return null
	return name
}

function collectConfigUseFields(classBody: OxNode): Map<string, OxNode> {
	const fields = new Map<string, OxNode>()
	const members = Array.isArray(classBody.body) ? classBody.body : []
	for (const member of members) {
		if (!isNodeLike(member) || member.type !== 'PropertyDefinition' || !member.value) continue
		if (!configUse(member.value)) continue
		const fieldName = getStaticPropertyName(member.key, Boolean(member.computed))
		if (fieldName) fields.set(fieldName, member)
	}
	return fields
}

const issuesByProgram = new WeakMap<
	OxNode,
	ReturnType<typeof analyzeConfigDeclarations>['issues']
>()

function declarationRule(
	description: string,
	...ids: Array<'topLevel' | 'privateField' | 'nonObject' | 'multiple'>
) {
	return createRule(
		{
			type: 'problem',
			docs: { description },
			messages: Object.fromEntries(ids.map((id) => [id, '{{reason}}'])),
		},
		(context) => ({
			Program(program) {
				let issues = issuesByProgram.get(program)
				if (!issues) {
					issues = mayUseConfigs(context.sourceCode.getText(program))
						? analyzeConfigDeclarations(program, context.sourceCode.visitorKeys).issues
						: []
					issuesByProgram.set(program, issues)
				}
				for (const issue of issues)
					if (ids.includes(issue.id))
						report(context, issue.node, issue.id, { reason: issue.message })
			},
		}),
	)
}

const configsUseNoEarlyRead = createRule(
	{
		type: 'problem',
		docs: { description: 'Prevent reading configs.use sentinels before runtime injection' },
		messages: {
			earlyRead:
				'`this.{{field}}` comes from `this.configs.use(...)`; do not read it in field initializers or constructors. Read it in `init()` or later methods.',
		},
	},
	(context) => ({
		ClassBody(node) {
			const fields = collectConfigUseFields(node)
			if (fields.size === 0) return
			const fieldNames = new Set(fields.keys())
			const visitorKeys = context.sourceCode.visitorKeys
			const members = Array.isArray(node.body) ? node.body : []

			for (const member of members) {
				if (!isNodeLike(member)) continue
				if (member.type === 'PropertyDefinition' && member.value) {
					const fieldValue = isNodeLike(member.value) ? member.value : null
					if (!fieldValue) continue
					const fieldName = getStaticPropertyName(member.key, Boolean(member.computed))
					if (fieldName && fields.get(fieldName) === member) continue
					walkNode(
						fieldValue,
						visitorKeys,
						(candidate) => {
							const accessedField = isThisFieldAccess(candidate, fieldNames)
							if (accessedField) report(context, candidate, 'earlyRead', { field: accessedField })
						},
						{ root: fieldValue, skipNestedExecution: true },
					)
					continue
				}
				if (
					member.type === 'MethodDefinition' &&
					member.kind === 'constructor' &&
					isNodeLike(member.value) &&
					isNodeLike(member.value.body)
				) {
					const constructorBody = member.value.body
					walkNode(
						constructorBody,
						visitorKeys,
						(candidate) => {
							const accessedField = isThisFieldAccess(candidate, fieldNames)
							if (accessedField) report(context, candidate, 'earlyRead', { field: accessedField })
						},
						{ root: constructorBody, skipNestedExecution: true },
					)
				}
			}
		},
	}),
)

const configsUseNoRedefault = createRule(
	{
		type: 'problem',
		docs: { description: 'Prevent re-defaulting configs.use outputs with ?? or ||' },
		fixable: 'code',
		messages: {
			redefault:
				'`this.{{field}}` already comes from schema-normalized config. Do not re-default it with `{{operator}}`.',
		},
	},
	(context) => ({
		ClassBody(node) {
			const fields = collectConfigUseFields(node)
			if (fields.size === 0) return
			const fieldNames = new Set(fields.keys())
			const visitorKeys = context.sourceCode.visitorKeys
			const members = Array.isArray(node.body) ? node.body : []

			for (const member of members) {
				if (!isNodeLike(member)) continue
				const root =
					member.type === 'PropertyDefinition'
						? unwrapExpression(member.value)
						: member.type === 'MethodDefinition'
							? isNodeLike(member.value)
								? unwrapExpression(member.value.body)
								: null
							: null
				if (!root) continue
				walkNode(
					root,
					visitorKeys,
					(candidate) => {
						const expression = unwrapExpression(candidate)
						if (
							expression?.type === 'LogicalExpression' &&
							(expression.operator === '??' || expression.operator === '||')
						) {
							const left = getNodeField(expression, 'left')
							const field = isThisFieldAccess(left, fieldNames)
							if (!field || !left) return
							report(
								context,
								expression,
								'redefault',
								{ field, operator: expression.operator },
								expression.operator === '??'
									? {
											fix: (fixer) =>
												fixer.replaceText(expression, context.sourceCode.getText(left)),
										}
									: undefined,
							)
						}
						if (
							expression?.type === 'AssignmentExpression' &&
							(expression.operator === '??=' || expression.operator === '||=')
						) {
							const left = getNodeField(expression, 'left')
							const field = isThisFieldAccess(left, fieldNames)
							if (!field || !left) return
							report(
								context,
								expression,
								'redefault',
								{ field, operator: expression.operator },
								expression.operator === '??='
									? {
											fix: (fixer) =>
												fixer.replaceText(expression, context.sourceCode.getText(left)),
										}
									: undefined,
							)
						}
					},
					{ root, skipNestedExecution: true },
				)
			}
		},
	}),
)

export const configsRules: Record<string, OxRule> = {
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
