import {
	pluginClassBindings,
	constructorParameters,
	constructorTypeName,
	isModuleBindingVisible,
} from '../../compiler/plugin-ast.ts'
import { pluginBindingRules } from './plugin-bindings.ts'
import { getStaticPropertyName, unwrapExpression } from '../../compiler/ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'

const pluginConstructorCanonicalDependencies = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Require Plugin and Part constructor dependencies to use direct value imports from canonical public entries',
		},
		messages: {
			typeOnly:
				'`{{name}}` is a required Plugin constructor dependency and must use a direct value import so package resolution remains mandatory.',
			unprovable:
				'Plugin constructor parameters must be direct imported Plugin references or same-module marked/abstract Plugin references so the toolchain can prove public export provenance.',
		},
	},
	(context) => ({
		Program(program) {
			const { classes, imports } = context.module
			const localPluginTypes = new Set<string>()
			const owners = []
			for (const owner of classes) {
				const { marker, base, part } = pluginClassBindings(program, owner, context.ancestors)
				const name = getStaticPropertyName(owner.id)
				if (name && (marker || (base && owner.abstract))) localPluginTypes.add(name)
				if ((marker || part) && !owner.abstract && !owner.declare) owners.push(owner)
			}
			for (const owner of owners) {
				for (const parameter of constructorParameters(owner)) {
					const name = constructorTypeName(parameter)
					const imported = name ? imports.get(name) : undefined
					if (name && imported?.typeOnly)
						report(context, imported.declaration, 'typeOnly', { name })
					else if (!imported && (!name || !localPluginTypes.has(name)))
						report(context, parameter, 'unprovable')
				}
			}
		},
	}),
)

const pluginNoProcessExit = createRule(
	{
		type: 'problem',
		docs: { description: 'Disallow process.exit(...) inside Plugin and PluginPart classes' },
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
			const { ancestors, module, program } = context
			const binding = module.imports.get('process')
			if (
				module.locals.has('process') ||
				(binding &&
					!binding.typeOnly &&
					binding.source !== 'node:process' &&
					binding.source !== 'process')
			)
				return
			for (let index = ancestors.length - 1; index >= 0; index--) {
				const owner = ancestors[index]!
				if (owner.type !== 'ClassDeclaration' && owner.type !== 'ClassExpression') continue
				const { marker, part } = pluginClassBindings(program, owner, ancestors.slice(0, index))
				if (marker || part) {
					if (isModuleBindingVisible('process', ancestors)) report(context, node, 'exit')
					return
				}
			}
		},
	}),
)

export const pluginsRules: typeof pluginBindingRules &
	Record<'plugin-no-process-exit' | 'plugin-constructor-canonical-dependencies', SourceLintRule> = {
	...pluginBindingRules,
	'plugin-no-process-exit': pluginNoProcessExit,
	'plugin-constructor-canonical-dependencies': pluginConstructorCanonicalDependencies,
}
