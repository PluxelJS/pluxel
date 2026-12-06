import type { OxNode } from './workspace/oxlint/types.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
} from './workspace/oxlint/shared/ast.ts'

export const pluginAuthoringPackages = new Set(['@pluxel/core', '@pluxel/core/internal/test'])

type ImportedName = {
	source: string
	imported: string | null
	namespace: boolean
	typeOnly: boolean
}
type Expression = {
	type?: unknown
	name?: unknown
	value?: unknown
	computed?: unknown
	object?: Expression
	property?: Expression
}

/** Resolve an ESTree reference to one of the framework's declaration primitives. */
export function authoringBinding<T extends ImportedName>(
	expression: Expression | undefined | null,
	name: string,
	imports: ReadonlyMap<string, T>,
): T | undefined {
	if (!expression) return undefined
	const namespace = expression.type === 'MemberExpression'
	if (namespace) {
		const property = expression.property
		const member =
			property?.type === 'Literal' ? property.value : !expression.computed && property?.name
		if (member !== name) return undefined
	}
	const identifier = namespace ? expression.object : expression
	if (identifier?.type !== 'Identifier' || typeof identifier.name !== 'string') return undefined
	const binding = imports.get(identifier.name)
	if (!binding || binding.typeOnly || !pluginAuthoringPackages.has(binding.source)) return undefined
	return binding.namespace === namespace && (namespace || binding.imported === name)
		? binding
		: undefined
}

/** Return the actual decorator so compiler diagnostics and lint use the same import identity. */
export function findPluginMarker(node: unknown, imports: ReadonlyMap<string, ImportedName>) {
	if (!isNodeLike(node)) return undefined
	return getNodeArrayField(node, 'decorators').find((decorator) => {
		const expression = getNodeField(decorator, 'expression')
		const callee =
			expression?.type === 'CallExpression' ? getNodeField(expression, 'callee') : expression
		return authoringBinding(callee, 'Plugin', imports)
	})
}

export type Binding = {
	declaration: OxNode
	specifier: OxNode
	source: string
	local: string
	imported: string | null
	typeOnly: boolean
	namespace: boolean
}

export function importsOf(program: OxNode) {
	const bindings = new Map<string, Binding>()
	for (const declaration of getNodeArrayField(program, 'body')) {
		if (declaration.type !== 'ImportDeclaration') continue
		const source = getNodeField(declaration, 'source')?.value
		if (typeof source !== 'string') continue
		for (const specifier of getNodeArrayField(declaration, 'specifiers')) {
			const local = getStaticPropertyName(specifier.local)
			if (!local) continue
			bindings.set(local, {
				declaration,
				specifier,
				local,
				source,
				imported: getStaticPropertyName(specifier.imported),
				namespace: specifier.type === 'ImportNamespaceSpecifier',
				typeOnly: declaration.importKind === 'type' || specifier.importKind === 'type',
			})
		}
	}
	return bindings
}

export function topLevelClasses(program: OxNode): OxNode[] {
	const out: OxNode[] = []
	for (const raw of Array.isArray(program.body) ? program.body : []) {
		if (!isNodeLike(raw)) continue
		const node =
			raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration'
				? getNodeField(raw, 'declaration')
				: raw
		if (node?.type === 'ClassDeclaration') out.push(node)
	}
	return out
}

/** Does this parsed module declare a concrete Plugin, including one missing its marker? */
export function declaresConcretePlugin(program: {
	type: 'Program'
	body: readonly unknown[]
}): boolean {
	const imports = importsOf(program)
	return topLevelClasses(program).some(
		(node) =>
			!node.abstract &&
			!node.declare &&
			Boolean(node.id) &&
			(Boolean(findPluginMarker(node, imports)) ||
				Boolean(authoringBinding(getNodeField(node, 'superClass'), 'BasePlugin', imports))),
	)
}

export function constructorTypeName(parameter: OxNode): string | null {
	const value =
		parameter.type === 'TSParameterProperty' ? getNodeField(parameter, 'parameter') : parameter
	const annotation = value ? getNodeField(value, 'typeAnnotation') : null
	const type = annotation ? getNodeField(annotation, 'typeAnnotation') : null
	if (type?.type !== 'TSTypeReference') return null
	const typeName = getNodeField(type, 'typeName')
	return typeName?.type === 'Identifier' && typeof typeName.name === 'string' ? typeName.name : null
}
