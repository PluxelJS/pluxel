import { isModuleBindingVisible } from '../../compiler/plugin-ast.ts'
import { ALLOWED_GET_LOGGER_PATHS } from '../shared/constants.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	unwrapExpression,
} from '../../compiler/ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'

const noDirectLogtapeGetLogger = createRule(
	{
		type: 'problem',
		docs: { description: 'Keep direct getLogger() usage inside logger infrastructure only' },
		messages: {
			direct:
				'Use `ctx.logger`, its `getDebugChannel(...)`, or pluxel logger helpers instead of using LogTape `getLogger()` directly here.',
		},
	},
	(context) => {
		if (ALLOWED_GET_LOGGER_PATHS.some((segment) => context.filename.includes(segment))) return {}
		const { imports } = context.module
		const hasNamespace = [...imports.values()].some(
			(binding) => binding.source === '@logtape/logtape' && binding.namespace && !binding.typeOnly,
		)
		return {
			ImportDeclaration(node) {
				if (
					node.importKind === 'type' ||
					getNodeField(node, 'source')?.value !== '@logtape/logtape'
				)
					return
				for (const specifier of getNodeArrayField(node, 'specifiers')) {
					if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue
					if (getStaticPropertyName(specifier.imported) === 'getLogger')
						report(context, specifier, 'direct')
				}
			},
			MemberExpression: hasNamespace
				? (node) => {
						if (getStaticPropertyName(node.property, Boolean(node.computed)) !== 'getLogger') return
						const receiver = unwrapExpression(node.object)
						const local =
							receiver?.type === 'Identifier' && typeof receiver.name === 'string'
								? receiver.name
								: undefined
						const binding = local ? imports.get(local) : undefined
						if (
							local &&
							binding?.source === '@logtape/logtape' &&
							binding.namespace &&
							!binding.typeOnly &&
							isModuleBindingVisible(local, context.ancestors)
						)
							report(context, node, 'direct')
					}
				: undefined,
		}
	},
)

export const importsRules: Record<'no-direct-logtape-get-logger', SourceLintRule> = {
	'no-direct-logtape-get-logger': noDirectLogtapeGetLogger,
}
