import { ALLOWED_TOP_LEVEL_CLASS_WRAPPERS } from '../shared/constants.ts'
import {
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'
import { pluginClassBindings } from '../../compiler/plugin-ast.ts'

function isPartsUse(node: EstreeNode): boolean {
	const callee = unwrapExpression(node.callee)
	if (callee?.type !== 'MemberExpression') return false
	if (getStaticPropertyName(callee.property, Boolean(callee.computed)) !== 'use') return false
	const parts = unwrapExpression(callee.object)
	if (parts?.type !== 'MemberExpression') return false
	return (
		getNodeField(parts, 'object')?.type === 'ThisExpression' &&
		getStaticPropertyName(parts.property, Boolean(parts.computed)) === 'parts'
	)
}

const pluginPartStaticOccurrences = createRule(
	{
		type: 'problem',
		docs: { description: 'Require PluginPart occurrences to be statically lowerable class fields' },
		messages: {
			field:
				'`this.parts.use(...)` must be the complete initializer of a normal, non-static class field.',
			owner: '`this.parts.use(...)` is only available in a concrete @Plugin or PluginPart class.',
			argument: '`this.parts.use(...)` requires exactly one PluginPart value identifier.',
			topLevel: 'PluginPart owner classes must stay at module top level for semantic lowering.',
		},
	},
	(context) => ({
		CallExpression(node) {
			if (!isPartsUse(node)) return
			const { ancestors, program } = context
			const classIndex = ancestors.findLastIndex(
				(ancestor) => ancestor.type === 'ClassDeclaration' || ancestor.type === 'ClassExpression',
			)
			const owner = classIndex === -1 ? undefined : ancestors[classIndex]
			const facts = owner && pluginClassBindings(program, owner, ancestors.slice(0, classIndex))
			if (!owner || owner.abstract || owner.declare || (!facts?.marker && !facts?.part)) {
				report(context, node, 'owner')
			}
			if (
				classIndex !== -1 &&
				!ancestors
					.slice(0, classIndex)
					.every((ancestor) => ALLOWED_TOP_LEVEL_CLASS_WRAPPERS.has(ancestor.type))
			) {
				report(context, owner ?? node, 'topLevel')
			}
			const field = ancestors.at(-1)
			if (
				field?.type !== 'PropertyDefinition' ||
				field.value !== node ||
				field.static === true ||
				field.computed === true ||
				(isNodeLike(field.key) && field.key.type === 'PrivateIdentifier') ||
				!getStaticPropertyName(field.key, false)
			) {
				report(context, node, 'field')
			}
			const args = Array.isArray(node.arguments) ? node.arguments : []
			if (args.length !== 1 || !isNodeLike(args[0]) || args[0].type !== 'Identifier') {
				report(context, node, 'argument')
			}
		},
	}),
)

const pluginPartClassContract = createRule(
	{
		type: 'problem',
		docs: { description: 'Keep PluginPart classes concrete and out of the Plugin graph' },
		messages: {
			abstract: 'PluginPart must be concrete; composition does not support Part inheritance.',
			marked: 'PluginPart must not use @Plugin; it is owned by a Plugin and has no graph identity.',
		},
	},
	(context) => {
		function inspect(node: EstreeNode) {
			const { marker, part } = pluginClassBindings(context.program, node, context.ancestors)
			if (!part) return
			if (node.abstract === true) report(context, node, 'abstract')
			if (marker) report(context, node, 'marked')
		}
		return { ClassDeclaration: inspect, ClassExpression: inspect }
	},
)

export const pluginPartsRules: Record<
	'plugin-part-static-occurrences' | 'plugin-part-class-contract',
	SourceLintRule
> = {
	'plugin-part-static-occurrences': pluginPartStaticOccurrences,
	'plugin-part-class-contract': pluginPartClassContract,
}
