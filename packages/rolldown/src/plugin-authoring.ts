import {
	bindingNames,
	blockBindings,
	factoryBindings,
} from './rolldown/plugins/configSourceScope.ts'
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
	visible?: (local: string) => boolean,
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
	return (!visible || visible(identifier.name)) &&
		binding.namespace === namespace &&
		(namespace || binding.imported === name)
		? binding
		: undefined
}

/** Return the actual decorator so compiler diagnostics and lint use the same import identity. */
export function findPluginMarker(
	node: unknown,
	imports: ReadonlyMap<string, ImportedName>,
	visible?: (local: string) => boolean,
) {
	if (!isNodeLike(node)) return undefined
	return getNodeArrayField(node, 'decorators').find((decorator) => {
		const expression = getNodeField(decorator, 'expression')
		const callee =
			expression?.type === 'CallExpression' ? getNodeField(expression, 'callee') : expression
		return authoringBinding(callee, 'Plugin', imports, visible)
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

interface ModuleAuthoring {
	imports: ReadonlyMap<string, Binding>
	classes: readonly OxNode[]
	classSet: ReadonlySet<OxNode>
	constants: ReadonlyMap<string, OxNode>
	locals: ReadonlySet<string>
}

const moduleAuthoring = new WeakMap<OxNode, ModuleAuthoring>()

export function indexAuthoringModule(program: OxNode): ModuleAuthoring {
	const cached = moduleAuthoring.get(program)
	if (cached) return cached
	const imports = new Map<string, Binding>()
	const classes: OxNode[] = []
	const constants = new Map<string, OxNode>()
	const locals = new Set<string>()
	for (const statement of getNodeArrayField(program, 'body')) {
		const declaration =
			statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration'
				? getNodeField(statement, 'declaration')
				: statement
		if (!declaration) continue
		if (declaration.type === 'ImportDeclaration') {
			const source = getNodeField(declaration, 'source')?.value
			if (typeof source !== 'string') continue
			for (const specifier of getNodeArrayField(declaration, 'specifiers')) {
				const local = getStaticPropertyName(specifier.local)
				if (!local) continue
				imports.set(local, {
					declaration,
					specifier,
					local,
					source,
					imported: getStaticPropertyName(specifier.imported),
					namespace: specifier.type === 'ImportNamespaceSpecifier',
					typeOnly: declaration.importKind === 'type' || specifier.importKind === 'type',
				})
			}
		} else if (declaration.type === 'ClassDeclaration') {
			classes.push(declaration)
			bindingNames(getNodeField(declaration, 'id') ?? undefined, locals)
		} else if (declaration.type === 'VariableDeclaration') {
			for (const item of getNodeArrayField(declaration, 'declarations')) {
				const id = getNodeField(item, 'id')
				bindingNames(id ?? undefined, locals)
				const name = getStaticPropertyName(id)
				if (declaration.kind === 'const' && name && isNodeLike(item.init))
					constants.set(name, item.init)
			}
		} else if (declaration.type === 'FunctionDeclaration') {
			bindingNames(getNodeField(declaration, 'id') ?? undefined, locals)
		}
	}
	const index = { imports, classes, classSet: new Set(classes), constants, locals }
	moduleAuthoring.set(program, index)
	return index
}

export function importsOf(program: OxNode): ReadonlyMap<string, Binding> {
	return indexAuthoringModule(program).imports
}

export function topLevelClasses(program: OxNode): readonly OxNode[] {
	return indexAuthoringModule(program).classes
}

const lexicalBindings = new WeakMap<OxNode, ReadonlySet<string>>()

// These checks only resolve statically spelled values against their module binding.
// Reuse config source's inventory of local bindings; repair still uses Oxlint scope.
export function isModuleBindingVisible(local: string, ancestors: readonly OxNode[]): boolean {
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const scope = ancestors[index]!
		let locals = lexicalBindings.get(scope)
		if (!locals) {
			switch (scope.type) {
				case 'FunctionDeclaration':
				case 'FunctionExpression':
				case 'ArrowFunctionExpression':
					locals = factoryBindings(scope)
					break
				case 'BlockStatement':
				case 'StaticBlock':
					locals = blockBindings(scope)
					break
				case 'ClassDeclaration':
				case 'ClassExpression':
					locals = bindingNames(getNodeField(scope, 'id') ?? undefined)
					break
				case 'CatchClause':
					locals = bindingNames(getNodeField(scope, 'param') ?? undefined)
					break
				case 'ForStatement':
				case 'ForInStatement':
				case 'ForOfStatement': {
					const declaration = getNodeField(scope, 'init') ?? getNodeField(scope, 'left')
					if (declaration?.type !== 'VariableDeclaration') continue
					const names = new Set<string>()
					for (const item of getNodeArrayField(declaration, 'declarations'))
						bindingNames(getNodeField(item, 'id') ?? undefined, names)
					locals = names
					break
				}
				default:
					continue
			}
			lexicalBindings.set(scope, locals)
		}
		if (locals.has(local)) return false
	}
	return true
}

const classAuthoring = new WeakMap<
	OxNode,
	{
		marker: OxNode | undefined
		base: Binding | undefined
		part: Binding | undefined
	}
>()

/** Resolve class head bindings at their declaration, outside the class body. */
export function authoringClass(program: OxNode, node: OxNode, ancestors: readonly OxNode[]) {
	const cached = classAuthoring.get(node)
	if (cached) return cached
	const { imports, classSet } = indexAuthoringModule(program)
	const visible = classSet.has(node)
		? undefined
		: (local: string) => isModuleBindingVisible(local, ancestors)
	const superclass = getNodeField(node, 'superClass')
	const facts = {
		marker: findPluginMarker(node, imports, visible),
		base: authoringBinding(superclass, 'BasePlugin', imports, visible),
		part: authoringBinding(superclass, 'PluginPart', imports, visible),
	}
	classAuthoring.set(node, facts)
	return facts
}

/** Does this parsed module declare a concrete Plugin, including one missing its marker? */
export function declaresConcretePlugin(program: {
	type: 'Program'
	body: readonly unknown[]
}): boolean {
	return topLevelClasses(program).some((node) => {
		if (node.abstract || node.declare || !node.id) return false
		const { marker, base } = authoringClass(program, node, [])
		return Boolean(marker || base)
	})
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

const constructors = new WeakMap<OxNode, readonly OxNode[]>()

export function constructorParameters(owner: OxNode): readonly OxNode[] {
	const cached = constructors.get(owner)
	if (cached) return cached
	const body = getNodeField(owner, 'body')
	const parameters: OxNode[] = []
	for (const member of body ? getNodeArrayField(body, 'body') : []) {
		if (member.type !== 'MethodDefinition' || member.kind !== 'constructor') continue
		const value = getNodeField(member, 'value')
		if (value) parameters.push(...getNodeArrayField(value, 'params'))
	}
	constructors.set(owner, parameters)
	return parameters
}
