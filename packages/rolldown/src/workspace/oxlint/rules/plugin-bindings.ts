import { getNodeArrayField, getNodeField, getStaticPropertyName } from '../shared/ast.ts'
import {
	importsOf,
	authoringBinding,
	constructorTypeName,
	findPluginMarker,
	topLevelClasses,
	type Binding,
} from '../../../plugin-authoring.ts'
import { createRule, report } from '../shared/rule.ts'
import type { OxNode, OxRuleContext } from '../types.ts'

// A manually applied Plugin(options)(Class) needs an author to relocate its options.
function manuallyDecorated(node: OxNode, context: OxRuleContext, imports: Map<string, Binding>) {
	return context.sourceCode.getDeclaredVariables(node).some(({ references }) =>
		references.some(({ identifier }) => {
			const use = context.sourceCode.getAncestors(identifier).at(-1)
			if (use?.type !== 'CallExpression' || getNodeArrayField(use, 'arguments')[0] !== identifier)
				return false
			const factory = getNodeField(use, 'callee')
			return (
				factory?.type === 'CallExpression' &&
				Boolean(authoringBinding(getNodeField(factory, 'callee'), 'Plugin', imports))
			)
		}),
	)
}

const pluginRegistration = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: { description: 'Mark concrete BasePlugin declarations with the Pluxel decorator' },
		messages: { missing: '{{name}} extends BasePlugin. Add the Plugin decorator from {{source}}.' },
	},
	(context) => ({
		Program(program) {
			if (/\.d\.[cm]?ts$/i.test(context.filename)) return
			const imports = importsOf(program)
			for (const node of topLevelClasses(program)) {
				if (node.abstract || node.declare || !node.id) continue
				const base = authoringBinding(getNodeField(node, 'superClass'), 'BasePlugin', imports)
				if (!base || findPluginMarker(node, imports)) continue
				const parent = context.sourceCode.getAncestors(node).at(-1)
				const statement = parent?.type.startsWith('Export') ? parent : node
				const marker = [...imports.values()].find(
					(binding) =>
						binding.source === base.source && !binding.typeOnly && binding.imported === 'Plugin',
				)
				const namespace = base.specifier.type === 'ImportNamespaceSpecifier'
				const local = marker?.local ?? (namespace ? `${base.local}.Plugin` : 'Plugin')
				const addImport = !marker && !namespace
				const scope = context.sourceCode.getScope(base.declaration)
				const collision =
					scope.set.has('Plugin') ||
					scope.through.some(({ identifier }) => identifier.name === 'Plugin')
				report(
					context,
					node,
					'missing',
					{ name: getStaticPropertyName(node.id), source: base.source },
					{
						fix:
							(addImport && collision) || manuallyDecorated(node, context, imports)
								? undefined
								: (fixer) => [
										...(addImport ? [fixer.insertTextAfter(base.specifier, ', Plugin')] : []),
										fixer.insertTextBefore(statement, `@${local}()\n`),
									],
					},
				)
			}
		},
	}),
)

function requiredConstructorTypes(program: OxNode, imports: Map<string, Binding>) {
	const required = new Set<string>()
	for (const node of topLevelClasses(program)) {
		if (node.abstract || node.declare) continue
		const base = getNodeField(node, 'superClass')
		if (
			!findPluginMarker(node, imports) &&
			!authoringBinding(base, 'BasePlugin', imports) &&
			!authoringBinding(base, 'PluginPart', imports)
		)
			continue
		const body = getNodeField(node, 'body')
		for (const member of body ? getNodeArrayField(body, 'body') : []) {
			if (member.kind !== 'constructor') continue
			const value = getNodeField(member, 'value')
			for (const param of value ? getNodeArrayField(value, 'params') : []) {
				const name = constructorTypeName(param)
				if (name) required.add(name)
			}
		}
	}
	return required
}

function optionalTypeBindings(program: OxNode, imports: Map<string, Binding>) {
	const targets = new Set<Binding>()
	for (const declaration of getNodeArrayField(program, 'body')) {
		if (declaration.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue
		for (const item of getNodeArrayField(declaration, 'declarations')) {
			const call = getNodeField(item, 'init')
			if (
				call?.type !== 'CallExpression' ||
				!authoringBinding(getNodeField(call, 'callee'), 'definePluginRef', imports)
			)
				continue
			const args = getNodeField(call, 'typeArguments')
			const types = args ? getNodeArrayField(args, 'params') : []
			if (
				types.length !== 1 ||
				types[0]?.type !== 'TSTypeReference' ||
				getNodeArrayField(call, 'arguments').length > 0
			)
				continue
			const local = getStaticPropertyName(types[0].typeName)
			const binding = local && imports.get(local)
			if (
				binding &&
				binding.specifier.type === 'ImportSpecifier' &&
				binding.declaration.importKind !== 'type'
			)
				targets.add(binding)
		}
	}
	return targets
}

function onlyTypeReferences(binding: Binding, context: OxRuleContext) {
	const [variable] = context.sourceCode.getDeclaredVariables(binding.specifier)
	return (
		variable &&
		variable.references.length > 0 &&
		variable.references.every(({ identifier }) => {
			const ancestors = context.sourceCode.getAncestors(identifier)
			let name = identifier
			let parent = ancestors.pop()
			while (parent?.type === 'TSQualifiedName' && parent.left === name) {
				name = parent
				parent = ancestors.pop()
			}
			return (
				(parent?.type === 'TSTypeReference' && parent.typeName === name) ||
				(parent?.type === 'TSTypeQuery' && parent.exprName === name) ||
				((parent?.type === 'TSInterfaceHeritage' || parent?.type === 'TSClassImplements') &&
					parent.expression === name) ||
				(parent?.type === 'ExportSpecifier' &&
					(parent.exportKind === 'type' || ancestors.at(-1)?.exportKind === 'type'))
			)
		})
	)
}

const optionalPluginTypeImport = createRule(
	{
		type: 'problem',
		fixable: 'code',
		docs: { description: 'Erase imports used only as optional Plugin references' },
		messages: {
			typeOnly: 'Use a type-only import for {{names}} in definePluginRef().',
			mixed:
				'{{name}} is also used as a value or constructor dependency. Give definePluginRef() a separate type-only binding.',
		},
	},
	(context) => ({
		Program(program) {
			const imports = importsOf(program)
			const targets = optionalTypeBindings(program, imports)
			if (targets.size === 0) return
			const required = requiredConstructorTypes(program, imports)
			const byDeclaration = new Map<OxNode, Binding[]>()
			for (const binding of targets) {
				if (
					!binding.typeOnly &&
					(required.has(binding.local) || !onlyTypeReferences(binding, context))
				) {
					report(context, binding.specifier, 'mixed', { name: binding.local })
					continue
				}
				const group = byDeclaration.get(binding.declaration) ?? []
				group.push(binding)
				byDeclaration.set(binding.declaration, group)
			}
			for (const [declaration, group] of byDeclaration) {
				const specifiers = getNodeArrayField(declaration, 'specifiers')
				const missing = new Set(
					group.filter((binding) => !binding.typeOnly).map((binding) => binding.specifier),
				)
				// With verbatimModuleSyntax, an all-inline "import { type T }" can still load the package.
				const whole = specifiers.every(
					(specifier) => specifier.importKind === 'type' || missing.has(specifier),
				)
				if (!whole && missing.size === 0) continue
				report(
					context,
					declaration,
					'typeOnly',
					{ names: group.map(({ local }) => local).join(', ') },
					{
						fix(fixer) {
							if (!whole)
								return [...missing].map((specifier) => fixer.insertTextBefore(specifier, 'type '))
							const keyword = context.sourceCode.getFirstToken(declaration)!
							const fixes = [fixer.insertTextAfter(keyword, ' type')]
							for (const specifier of specifiers.filter((item) => item.importKind === 'type')) {
								const token = context.sourceCode.getFirstToken(specifier)!
								const spaces =
									context.sourceCode
										.getText(specifier)
										.slice(4)
										.match(/^[ \t]*/)?.[0].length ?? 0
								fixes.push(fixer.removeRange([token.range[0], token.range[1] + spaces]))
							}
							return fixes
						},
					},
				)
			}
		},
	}),
)

export const pluginBindingRules = {
	'plugin-base-class-requires-plugin-registration': pluginRegistration,
	'plugin-optional-type-import': optionalPluginTypeImport,
}
