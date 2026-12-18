import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	readIdentifier,
	unwrapExpression,
	type EstreeNode,
} from '../../compiler/ast.ts'
import {
	frameworkBinding,
	readPlainObjectProperty,
	type Binding,
} from '../../compiler/plugin-ast.ts'
import { createRule, report, type SourceLintRule } from '../shared/rule.ts'

const PORTABLE_HOST_APP_SOURCES = new Set([
	'@pluxel/host/application',
	'@pluxel/host/embedded',
	'@pluxel/host/cloudflare',
])
const HOST_APP_SOURCES = new Set(['@pluxel/host', ...PORTABLE_HOST_APP_SOURCES])

function hostImportBinding(
	callee: EstreeNode | null,
	imports: ReadonlyMap<string, Binding>,
): { source: string; imported: string } | undefined {
	if (!callee) return undefined
	if (callee.type === 'Identifier') {
		const local = readIdentifier(callee)
		const binding = local ? imports.get(local) : undefined
		return binding &&
			!binding.typeOnly &&
			!binding.namespace &&
			binding.imported &&
			HOST_APP_SOURCES.has(binding.source)
			? { source: binding.source, imported: binding.imported }
			: undefined
	}
	if (callee.type === 'MemberExpression' && callee.computed !== true) {
		const local = readIdentifier(callee.object)
		const binding = local ? imports.get(local) : undefined
		const prop = getStaticPropertyName(callee.property, false)
		return binding &&
			!binding.typeOnly &&
			binding.namespace &&
			prop &&
			HOST_APP_SOURCES.has(binding.source)
			? { source: binding.source, imported: prop }
			: undefined
	}
	return undefined
}

function isApplicationFactoryCall(
	callee: EstreeNode | null,
	imports: ReadonlyMap<string, Binding>,
): boolean {
	const resolved = hostImportBinding(callee, imports)
	if (!resolved) return false
	if (resolved.source === '@pluxel/host') return resolved.imported === 'defineHostApplication'
	return PORTABLE_HOST_APP_SOURCES.has(resolved.source) && resolved.imported === 'defineApplication'
}

function isPluginHelperCall(
	callee: EstreeNode | null,
	imports: ReadonlyMap<string, Binding>,
): boolean {
	return hostImportBinding(callee, imports)?.imported === 'plugin'
}

function resolveArrayLiteral(
	expr: EstreeNode | undefined,
	constants: ReadonlyMap<string, EstreeNode>,
): EstreeNode | undefined {
	const seen = new Set<string>()
	let current = unwrapExpression(expr)
	while (current?.type === 'Identifier' && typeof current.name === 'string') {
		if (seen.has(current.name)) return undefined
		seen.add(current.name)
		current = unwrapExpression(constants.get(current.name))
	}
	return current?.type === 'ArrayExpression' ? current : undefined
}

function collectFactoryConstants(factory: EstreeNode): Map<string, EstreeNode> {
	const constants = new Map<string, EstreeNode>()
	const body = unwrapExpression(getNodeField(factory, 'body'))
	if (body?.type !== 'BlockStatement') return constants
	for (const statement of getNodeArrayField(body, 'body')) {
		if (statement.type !== 'VariableDeclaration' || statement.kind !== 'const') continue
		for (const decl of getNodeArrayField(statement, 'declarations')) {
			const name = readIdentifier(decl.id)
			const init = getNodeField(decl, 'init')
			if (name && init) constants.set(name, init)
		}
	}
	return constants
}

function extractReturnedApplicationObject(factory: EstreeNode): EstreeNode | undefined {
	const body = unwrapExpression(getNodeField(factory, 'body'))
	if (!body) return undefined
	if (body.type === 'ObjectExpression') return body
	if (body.type !== 'BlockStatement') return undefined
	const statements = getNodeArrayField(body, 'body')
	const last = statements.at(-1)
	if (last?.type !== 'ReturnStatement') return undefined
	const arg = unwrapExpression(getNodeField(last, 'argument'))
	return arg?.type === 'ObjectExpression' ? arg : undefined
}

function extractPluginSelectorName(
	raw: EstreeNode,
	factoryConstants: ReadonlyMap<string, EstreeNode>,
	seen = new Set<string>(),
): string | undefined {
	const node = unwrapExpression(raw)
	if (!node) return undefined
	if (node.type === 'Identifier' && typeof node.name === 'string') {
		if (!seen.has(node.name) && factoryConstants.has(node.name)) {
			seen.add(node.name)
			const resolved = extractPluginSelectorName(
				factoryConstants.get(node.name)!,
				factoryConstants,
				seen,
			)
			if (resolved) return resolved
		}
		return node.name
	}
	if (node.type === 'CallExpression' && node.optional !== true) {
		const callee = unwrapExpression(node.callee)
		if (
			callee?.type === 'MemberExpression' &&
			callee.computed !== true &&
			callee.optional !== true &&
			getStaticPropertyName(callee.property, false) === 'fork' &&
			getNodeArrayField(node, 'arguments').length === 1
		) {
			const obj = getNodeField(callee, 'object')
			return obj ? extractPluginSelectorName(obj, factoryConstants, seen) : undefined
		}
	}
	return undefined
}

function extractNodeTarget(
	raw: EstreeNode,
	imports: ReadonlyMap<string, Binding>,
	factoryConstants: ReadonlyMap<string, EstreeNode>,
	seen = new Set<string>(),
): { node: EstreeNode; local: string; isNamespaceMember: boolean } | undefined {
	const node = unwrapExpression(raw)
	if (!node) return undefined
	if (node.type === 'Identifier' && typeof node.name === 'string') {
		if (!seen.has(node.name) && factoryConstants.has(node.name)) {
			seen.add(node.name)
			const resolved = extractNodeTarget(
				factoryConstants.get(node.name)!,
				imports,
				factoryConstants,
				seen,
			)
			if (resolved) return { ...resolved, node }
		}
		return { node, local: node.name, isNamespaceMember: false }
	}
	if (node.type === 'MemberExpression' && node.computed !== true) {
		const obj = unwrapExpression(node.object)
		if (obj?.type === 'Identifier' && typeof obj.name === 'string') {
			return { node, local: obj.name, isNamespaceMember: true }
		}
		return undefined
	}
	if (node.type !== 'CallExpression' || node.optional === true) return undefined
	const callee = unwrapExpression(node.callee)
	if (!callee) return undefined
	if (
		frameworkBinding(callee, 'resolvePluginNodeAddress', imports) ||
		frameworkBinding(callee, 'resolvePluginDefinitionAddress', imports)
	) {
		const args = getNodeArrayField(node, 'arguments')
		return args.length === 1 && args[0]
			? extractNodeTarget(args[0], imports, factoryConstants, seen)
			: undefined
	}
	if (callee.type === 'MemberExpression' && callee.computed !== true && callee.optional !== true) {
		const method = getStaticPropertyName(callee.property, false)
		const args = getNodeArrayField(node, 'arguments')
		if (
			(method === 'nodeAddress' && (args.length === 0 || args.length === 1)) ||
			(method === 'definitionAddress' && args.length === 0) ||
			(method === 'fork' && args.length === 1)
		) {
			const obj = getNodeField(callee, 'object')
			return obj ? extractNodeTarget(obj, imports, factoryConstants, seen) : undefined
		}
	}
	return undefined
}

function isControlImportSource(source: string): boolean {
	return (
		source === '@pluxel/core' ||
		source.startsWith('@pluxel/core/') ||
		source === '@pluxel/host' ||
		source.startsWith('@pluxel/host/') ||
		source.endsWith('/control') ||
		source.includes('/control/')
	)
}

const externalPluginsNoUnregisteredValueImport = createRule(
	{
		type: 'problem',
		docs: {
			description:
				'Disallow value-importing an unregistered Plugin class into externalPlugins; use import type + definePluginRef().nodeAddress() or a /control descriptor instead',
		},
		messages: {
			unregisteredValueImport:
				'`{{name}}` is value-imported from `{{source}}` for `externalPlugins` without being registered in `plugins: [...]`. Use `import type` with `definePluginRef<{{name}}>().nodeAddress()` or import a `/control` descriptor to avoid bundling the external plugin.',
		},
	},
	(context) => ({
		Program(program) {
			const { imports, constants } = context.module
			const hasDefineApp = [...imports.values()].some(
				(binding) =>
					!binding.typeOnly &&
					HOST_APP_SOURCES.has(binding.source) &&
					(binding.namespace ||
						(binding.source === '@pluxel/host'
							? binding.imported === 'defineHostApplication'
							: binding.imported === 'defineApplication')),
			)
			if (!hasDefineApp) return

			for (const statement of getNodeArrayField(program, 'body')) {
				if (statement.type !== 'ExportDefaultDeclaration') continue
				let decl = unwrapExpression(getNodeField(statement, 'declaration'))
				if (decl?.type === 'Identifier' && typeof decl.name === 'string') {
					const init = constants.get(decl.name)
					if (init) decl = unwrapExpression(init)
				}
				if (decl?.type !== 'CallExpression') continue
				if (!isApplicationFactoryCall(unwrapExpression(decl.callee), imports)) continue
				const args = getNodeArrayField(decl, 'arguments')
				const factory = args.length === 1 ? unwrapExpression(args[0]) : null
				if (
					!factory ||
					(factory.type !== 'ArrowFunctionExpression' && factory.type !== 'FunctionExpression')
				)
					continue
				const appObject = extractReturnedApplicationObject(factory)
				if (!appObject) continue
				const factoryConstants = collectFactoryConstants(factory)

				const registered = new Set<string>()
				const pluginsArray = resolveArrayLiteral(
					readPlainObjectProperty(appObject, 'plugins'),
					constants,
				)
				if (pluginsArray) {
					for (const element of getNodeArrayField(pluginsArray, 'elements')) {
						const item = unwrapExpression(element)
						if (!item) continue
						let selector: EstreeNode | undefined = item
						if (
							item.type === 'CallExpression' &&
							isPluginHelperCall(unwrapExpression(item.callee), imports)
						) {
							selector = getNodeArrayField(item, 'arguments')[0]
						}
						const name = selector
							? extractPluginSelectorName(selector, factoryConstants)
							: undefined
						if (name) registered.add(name)
					}
				}

				const externalArray = resolveArrayLiteral(
					readPlainObjectProperty(appObject, 'externalPlugins'),
					constants,
				)
				if (!externalArray) continue
				for (const element of getNodeArrayField(externalArray, 'elements')) {
					const entry = unwrapExpression(element)
					if (entry?.type !== 'ObjectExpression') continue
					const targetExpr = readPlainObjectProperty(entry, 'target')
					if (!targetExpr) continue
					const target = extractNodeTarget(targetExpr, imports, factoryConstants)
					if (!target) continue
					if (!target.isNamespaceMember && registered.has(target.local)) continue
					const binding = imports.get(target.local)
					if (!binding || binding.typeOnly) continue
					if (binding.namespace !== target.isNamespaceMember) continue
					if (isControlImportSource(binding.source)) continue
					report(context, target.node, 'unregisteredValueImport', {
						name: target.isNamespaceMember
							? `${target.local}.${getStaticPropertyName(target.node.property, false) ?? ''}`
							: target.local,
						source: binding.source,
					})
				}
			}
		},
	}),
)

export const externalPluginsRules: Record<
	'external-plugins-no-unregistered-value-import',
	SourceLintRule
> = {
	'external-plugins-no-unregistered-value-import': externalPluginsNoUnregisteredValueImport,
}
