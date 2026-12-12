import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	type EstreeNode,
} from '../../compiler/ast.ts'
import {
	frameworkBinding,
	pluginClassBindings,
	constructorParameters,
	constructorTypeName,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import { createRule, report, type AdaptFinding, type SourceLintRule } from '../shared/rule.ts'
import type { OxDiagnostic, OxRuleContext } from '../types.ts'

type Source = OxRuleContext['sourceCode']

// A manually applied Plugin(options)(Class) needs an author to relocate its options.
function manuallyDecorated(
	node: EstreeNode,
	source: Source,
	imports: ReadonlyMap<string, Binding>,
) {
	return source.getDeclaredVariables(node).some(({ references }) =>
		references.some(({ identifier }) => {
			const use = source.getAncestors(identifier).at(-1)
			if (use?.type !== 'CallExpression' || getNodeArrayField(use, 'arguments')[0] !== identifier)
				return false
			const factory = getNodeField(use, 'callee')
			return (
				factory?.type === 'CallExpression' &&
				Boolean(frameworkBinding(getNodeField(factory, 'callee'), 'Plugin', imports))
			)
		}),
	)
}

function addPluginDecorator(
	node: EstreeNode,
	base: Binding,
	imports: ReadonlyMap<string, Binding>,
): AdaptFinding {
	return (finding, source) => {
		const marker = [...imports.values()].find(
			(binding) =>
				binding.source === base.source && !binding.typeOnly && binding.imported === 'Plugin',
		)
		const local = marker?.local ?? (base.namespace ? `${base.local}.Plugin` : 'Plugin')
		const addImport = !marker && !base.namespace
		if (addImport) {
			const scope = source.getScope(base.declaration)
			if (
				scope.set.has('Plugin') ||
				scope.through.some(({ identifier }) => identifier.name === 'Plugin')
			)
				return finding
		}
		if (manuallyDecorated(node, source, imports)) return finding
		const parent = source.getAncestors(node).at(-1)
		const statement = parent?.type.startsWith('Export') ? parent : node
		return {
			...finding,
			fix: (fixer) => [
				...(addImport ? [fixer.insertTextAfter(base.specifier, ', Plugin')] : []),
				fixer.insertTextBefore(statement, `@${local}()\n`),
			],
		}
	}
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
			const { classes, imports } = context.module
			for (const node of classes) {
				if (node.abstract || node.declare || !node.id) continue
				const { base, marker } = pluginClassBindings(program, node, context.ancestors)
				if (!base || marker) continue
				report(
					context,
					node,
					'missing',
					{ name: getStaticPropertyName(node.id), source: base.source },
					addPluginDecorator(node, base, imports),
				)
			}
		},
	}),
)

function optionalTypeBindings(program: EstreeNode, imports: ReadonlyMap<string, Binding>) {
	const targets = new Set<Binding>()
	for (const declaration of getNodeArrayField(program, 'body')) {
		if (declaration.type !== 'VariableDeclaration' || declaration.kind !== 'const') continue
		for (const item of getNodeArrayField(declaration, 'declarations')) {
			const call = getNodeField(item, 'init')
			if (
				call?.type !== 'CallExpression' ||
				!frameworkBinding(getNodeField(call, 'callee'), 'definePluginRef', imports)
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

function onlyTypeReferences(binding: Binding, source: Source) {
	const [variable] = source.getDeclaredVariables(binding.specifier)
	return (
		variable &&
		variable.references.length > 0 &&
		variable.references.every(({ identifier }) => {
			const ancestors = source.getAncestors(identifier)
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

function missingTypeImports(bindings: readonly Binding[]) {
	return new Set(
		bindings.filter((binding) => !binding.typeOnly).map((binding) => binding.specifier),
	)
}

function canEraseDeclaration(specifiers: readonly EstreeNode[], missing: ReadonlySet<EstreeNode>) {
	// With verbatimModuleSyntax, all-inline "import { type T }" can still load the package.
	return specifiers.every((specifier) => specifier.importKind === 'type' || missing.has(specifier))
}

function fixOptionalTypeImports(
	declaration: EstreeNode,
	specifiers: readonly EstreeNode[],
	group: readonly Binding[],
): AdaptFinding {
	return (finding, source) => {
		const diagnostics: OxDiagnostic[] = []
		const safe = []
		for (const binding of group) {
			if (binding.typeOnly || onlyTypeReferences(binding, source)) safe.push(binding)
			else
				diagnostics.push({
					node: binding.specifier,
					messageId: 'mixed',
					data: { name: binding.local },
				})
		}
		const missing = missingTypeImports(safe)
		const whole = canEraseDeclaration(specifiers, missing)
		if (!whole && missing.size === 0) return diagnostics
		diagnostics.push({
			...finding,
			data: { names: safe.map(({ local }) => local).join(', ') },
			fix(fixer) {
				if (!whole)
					return [...missing].map((specifier) => fixer.insertTextBefore(specifier, 'type '))
				const keyword = source.getFirstToken(declaration)!
				const fixes = [fixer.insertTextAfter(keyword, ' type')]
				for (const specifier of specifiers) {
					if (specifier.importKind !== 'type') continue
					const token = source.getFirstToken(specifier)!
					const spaces =
						source
							.getText(specifier)
							.slice(4)
							.match(/^[ \t]*/)?.[0].length ?? 0
					fixes.push(fixer.removeRange([token.range[0], token.range[1] + spaces]))
				}
				return fixes
			},
		})
		return diagnostics
	}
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
			const { classes, imports } = context.module
			const targets = optionalTypeBindings(program, imports)
			if (targets.size === 0) return
			const required = new Set<string>()
			for (const node of classes) {
				if (node.abstract || node.declare) continue
				const { base, marker, part } = pluginClassBindings(program, node, context.ancestors)
				if (!base && !marker && !part) continue
				for (const parameter of constructorParameters(node)) {
					const name = constructorTypeName(parameter)
					if (name) required.add(name)
				}
			}
			const byDeclaration = new Map<EstreeNode, Binding[]>()
			for (const binding of targets) {
				if (!binding.typeOnly && required.has(binding.local)) {
					report(context, binding.specifier, 'mixed', { name: binding.local })
					continue
				}
				const group = byDeclaration.get(binding.declaration) ?? []
				group.push(binding)
				byDeclaration.set(binding.declaration, group)
			}
			for (const [declaration, group] of byDeclaration) {
				const specifiers = getNodeArrayField(declaration, 'specifiers')
				const missing = missingTypeImports(group)
				if (missing.size === 0 && !canEraseDeclaration(specifiers, missing)) continue
				report(
					context,
					declaration,
					'typeOnly',
					{ names: group.map(({ local }) => local).join(', ') },
					fixOptionalTypeImports(declaration, specifiers, group),
				)
			}
		},
	}),
)

export const pluginBindingRules: Record<
	'plugin-base-class-requires-plugin-registration' | 'plugin-optional-type-import',
	SourceLintRule
> = {
	'plugin-base-class-requires-plugin-registration': pluginRegistration,
	'plugin-optional-type-import': optionalPluginTypeImport,
}
