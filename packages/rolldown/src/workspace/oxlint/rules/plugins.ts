import {
	constructorTypeName,
	topLevelClasses,
	importsOf,
	findPluginMarker,
} from '../../../plugin-authoring.ts'
import { pluginBindingRules } from './plugin-bindings.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	unwrapExpression,
} from '../shared/ast.ts'
import { createRule, report } from '../shared/rule.ts'
import type { OxNode, OxRule } from '../types.ts'

function decoratorName(node: unknown): string | null {
	if (!isNodeLike(node)) return null
	const expression = unwrapExpression(node.expression)
	if (!expression) return null
	const callee =
		expression.type === 'CallExpression' ? unwrapExpression(expression.callee) : expression
	if (callee?.type === 'Identifier' && typeof callee.name === 'string') return callee.name
	if (callee?.type !== 'MemberExpression') return null
	return getStaticPropertyName(callee.property, Boolean(callee.computed))
}

function isPluginClass(node: unknown): node is OxNode {
	return (
		isNodeLike(node) &&
		(node.type === 'ClassDeclaration' || node.type === 'ClassExpression') &&
		Array.isArray(node.decorators) &&
		node.decorators.some((decorator) => decoratorName(decorator) === 'Plugin')
	)
}

function className(node: OxNode): string {
	const id = getNodeField(node, 'id')
	return id?.type === 'Identifier' && typeof id.name === 'string' ? id.name : '<anonymous>'
}

function isAbstract(node: OxNode): boolean {
	return node.abstract === true
}

function directPluginBase(node: OxNode): boolean {
	const base = unwrapExpression(node.superClass)
	if (base?.type === 'Identifier') return base.name === 'BasePlugin'
	if (base?.type !== 'MemberExpression') return false
	const name = getStaticPropertyName(base.property, Boolean(base.computed))
	return name === 'BasePlugin'
}

function directPluginPart(node: OxNode): boolean {
	const base = unwrapExpression(node.superClass)
	if (base?.type === 'Identifier') return base.name === 'PluginPart'
	return (
		base?.type === 'MemberExpression' &&
		getStaticPropertyName(base.property, Boolean(base.computed)) === 'PluginPart'
	)
}

const pluginConstructorCanonicalDependencies = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Require Plugin constructor dependencies to use direct value imports from canonical public entries',
		},
		messages: {
			typeOnly:
				'`{{name}}` is a required Plugin constructor dependency and must use a direct value import so package resolution remains mandatory.',
			unprovable:
				'Plugin constructor parameters must be direct imported Plugin references or same-module marked/abstract Plugin references so the toolchain can prove public export provenance.',
		},
	},
	(context) => ({
		Program(node) {
			const imports = importsOf(node)
			const marked = (candidate: OxNode) =>
				isPluginClass(candidate) || findPluginMarker(candidate, imports)
			const localPluginTypes = new Set(
				topLevelClasses(node)
					.filter(
						(candidate) =>
							marked(candidate) || (isAbstract(candidate) && directPluginBase(candidate)),
					)
					.map(className),
			)
			for (const plugin of topLevelClasses(node).filter(marked)) {
				const body = getNodeField(plugin, 'body')
				for (const member of body ? getNodeArrayField(body, 'body') : []) {
					if (member.type !== 'MethodDefinition' || member.kind !== 'constructor') continue
					const value = getNodeField(member, 'value')
					for (const parameter of value ? getNodeArrayField(value, 'params') : []) {
						const name = constructorTypeName(parameter)
						if (!name) {
							report(context, parameter, 'unprovable')
							continue
						}
						const imported = imports.get(name)
						if (!imported) {
							if (localPluginTypes.has(name)) continue
							report(context, parameter, 'unprovable')
							continue
						}
						if (imported.typeOnly) {
							report(context, imported.declaration, 'typeOnly', { name })
						}
					}
				}
			}
		},
	}),
)

const pluginNoProcessExit = createRule(
	{
		type: 'problem',
		docs: { description: 'Disallow process.exit(...) inside @Plugin classes' },
		messages: {
			exit: 'Plugins must not call process.exit(...). Throw a lifecycle error and let the host decide process policy.',
		},
	},
	(context) => ({
		CallExpression(node) {
			const callee = unwrapExpression(node.callee)
			if (callee?.type !== 'MemberExpression') return
			if (getStaticPropertyName(callee.property, Boolean(callee.computed)) !== 'exit') return
			const object = unwrapExpression(callee.object)
			if (object?.type !== 'Identifier' || object.name !== 'process') return
			if (
				context.sourceCode
					.getAncestors(node)
					.some((ancestor) => isPluginClass(ancestor) || directPluginPart(ancestor))
			) {
				report(context, node, 'exit')
			}
		},
	}),
)

export const pluginsRules: Record<string, OxRule> = {
	...pluginBindingRules,
	'plugin-no-process-exit': pluginNoProcessExit,
	'plugin-constructor-canonical-dependencies': pluginConstructorCanonicalDependencies,
}
