import { bindingNames, blockBindings, factoryBindings } from './config-scope.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	unwrapExpression,
	type EstreeNode,
} from './ast.ts'

export const pluginDeclarationPackages: Set<string> = new Set([
	'@pluxel/core',
	'@pluxel/core/internal/test',
])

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
export function frameworkBinding<T extends ImportedName>(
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
	if (!binding || binding.typeOnly) return undefined
	if (!pluginDeclarationPackages.has(binding.source)) return undefined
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
): EstreeNode | undefined {
	if (!isNodeLike(node)) return undefined
	return getNodeArrayField(node, 'decorators').find((decorator) => {
		const expression = getNodeField(decorator, 'expression')
		const callee =
			expression?.type === 'CallExpression' ? getNodeField(expression, 'callee') : expression
		return frameworkBinding(callee, 'Plugin', imports, visible)
	})
}

export type Binding = {
	declaration: EstreeNode
	specifier: EstreeNode
	source: string
	local: string
	imported: string | null
	typeOnly: boolean
	namespace: boolean
}

interface ModuleBindings {
	imports: ReadonlyMap<string, Binding>
	classes: readonly EstreeNode[]
	classSet: ReadonlySet<EstreeNode>
	constants: ReadonlyMap<string, EstreeNode>
	locals: ReadonlySet<string>
}

const moduleBindings = new WeakMap<EstreeNode, ModuleBindings>()

export function indexModule(program: EstreeNode): ModuleBindings {
	const cached = moduleBindings.get(program)
	if (cached) return cached
	const imports = new Map<string, Binding>()
	const classes: EstreeNode[] = []
	const constants = new Map<string, EstreeNode>()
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
			// Ambient declarations describe an existing global and emit no binding.
			if (declaration.declare) continue
			for (const item of getNodeArrayField(declaration, 'declarations')) {
				const id = getNodeField(item, 'id')
				bindingNames(id ?? undefined, locals)
				const name = getStaticPropertyName(id)
				if (declaration.kind === 'const' && name && isNodeLike(item.init))
					constants.set(name, item.init)
			}
		} else if (
			declaration.type === 'FunctionDeclaration' ||
			(declaration.type === 'TSImportEqualsDeclaration' && declaration.importKind !== 'type')
		) {
			bindingNames(getNodeField(declaration, 'id') ?? undefined, locals)
		}
	}
	const index = { imports, classes, classSet: new Set(classes), constants, locals }
	moduleBindings.set(program, index)
	return index
}

export function importsOf(program: EstreeNode): ReadonlyMap<string, Binding> {
	return indexModule(program).imports
}

export function topLevelClasses(program: EstreeNode): readonly EstreeNode[] {
	return indexModule(program).classes
}

const lexicalBindings = new WeakMap<EstreeNode, ReadonlySet<string>>()

// These checks only resolve statically spelled values against their module binding.
// Reuse config source's inventory of local bindings; repair still uses Oxlint scope.
export function isModuleBindingVisible(local: string, ancestors: readonly EstreeNode[]): boolean {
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

const classBindings = new WeakMap<
	EstreeNode,
	{
		marker: EstreeNode | undefined
		base: Binding | undefined
		part: Binding | undefined
	}
>()

/** Resolve class head bindings at their declaration, outside the class body. */
export function pluginClassBindings(
	program: EstreeNode,
	node: EstreeNode,
	ancestors: readonly EstreeNode[],
): {
	marker: EstreeNode | undefined
	base: Binding | undefined
	part: Binding | undefined
} {
	const cached = classBindings.get(node)
	if (cached) return cached
	const { imports, classSet } = indexModule(program)
	const visible = classSet.has(node)
		? undefined
		: (local: string) => isModuleBindingVisible(local, ancestors)
	const superclass = getNodeField(node, 'superClass')
	const facts = {
		marker: findPluginMarker(node, imports, visible),
		base: frameworkBinding(superclass, 'BasePlugin', imports, visible),
		part: frameworkBinding(superclass, 'PluginPart', imports, visible),
	}
	classBindings.set(node, facts)
	return facts
}

/** Does this parsed module declare a concrete Plugin, including one missing its marker? */
export function declaresConcretePlugin(program: {
	type: 'Program'
	body: readonly unknown[]
}): boolean {
	return topLevelClasses(program).some((node) => {
		if (node.abstract || node.declare || !node.id) return false
		const { marker, base } = pluginClassBindings(program, node, [])
		return Boolean(marker || base)
	})
}

export function constructorTypeName(parameter: EstreeNode): string | null {
	const value =
		parameter.type === 'TSParameterProperty' ? getNodeField(parameter, 'parameter') : parameter
	const annotation = value ? getNodeField(value, 'typeAnnotation') : null
	const type = annotation ? getNodeField(annotation, 'typeAnnotation') : null
	if (type?.type !== 'TSTypeReference') return null
	const typeName = getNodeField(type, 'typeName')
	return typeName?.type === 'Identifier' && typeof typeName.name === 'string' ? typeName.name : null
}

const constructors = new WeakMap<EstreeNode, readonly EstreeNode[]>()

export function constructorParameters(owner: EstreeNode): readonly EstreeNode[] {
	const cached = constructors.get(owner)
	if (cached) return cached
	const body = getNodeField(owner, 'body')
	const parameters: EstreeNode[] = []
	for (const member of body ? getNodeArrayField(body, 'body') : []) {
		if (member.type !== 'MethodDefinition' || member.kind !== 'constructor') continue
		const value = getNodeField(member, 'value')
		if (value) parameters.push(...getNodeArrayField(value, 'params'))
	}
	constructors.set(owner, parameters)
	return parameters
}

/** Match `this.$use.<method>(...)` without matching legacy `this.configs.use` / `this.parts.use`. */
export function dollarUseCall(value: unknown, method: 'config' | 'part'): EstreeNode | null {
	const call = unwrapExpression(value)
	if (call?.type !== 'CallExpression') return null
	const callee = unwrapExpression(call.callee)
	if (
		callee?.type !== 'MemberExpression' ||
		getStaticPropertyName(callee.property, Boolean(callee.computed)) !== method
	)
		return null
	const target = unwrapExpression(callee.object)
	return target?.type === 'MemberExpression' &&
		unwrapExpression(target.object)?.type === 'ThisExpression' &&
		getStaticPropertyName(target.property, Boolean(target.computed)) === '$use'
		? call
		: null
}

/** Own `PropertyDefinition` members whose computed key binds `PLUXEL_SPEC`. Does not inspect superclasses. */
export function findPluxelSpecMembers<T extends ImportedName>(
	classNode: EstreeNode,
	imports: ReadonlyMap<string, T>,
	visible?: (local: string) => boolean,
): EstreeNode[] {
	const body = getNodeField(classNode, 'body')
	if (!body) return []
	const found: EstreeNode[] = []
	for (const member of getNodeArrayField(body, 'body')) {
		if (member.type !== 'PropertyDefinition' || member.computed !== true) continue
		const key = getNodeField(member, 'key')
		if (frameworkBinding(key, 'PLUXEL_SPEC', imports, visible)) found.push(member)
	}
	return found
}

export function isAsConstType(annotation: EstreeNode | null): boolean {
	if (annotation?.type !== 'TSTypeReference') return false
	const typeName = getNodeField(annotation, 'typeName')
	return typeName?.type === 'Identifier' && typeName.name === 'const'
}

export function inspectPluxelSpecInitializer(value: EstreeNode): Readonly<{
	expression: EstreeNode
	hasAsConst: boolean
	hasNonConstAs: boolean
}> {
	let current = value
	let hasAsConst = false
	let hasNonConstAs = false
	for (;;) {
		if (current.type === 'ParenthesizedExpression') {
			const next = getNodeField(current, 'expression')
			if (!next) break
			current = next
			continue
		}
		if (current.type === 'TSSatisfiesExpression') {
			const next = getNodeField(current, 'expression')
			if (!next) break
			current = next
			continue
		}
		if (current.type === 'TSAsExpression' || current.type === 'TSTypeAssertion') {
			const annotation = getNodeField(current, 'typeAnnotation')
			if (isAsConstType(annotation)) hasAsConst = true
			else hasNonConstAs = true
			const next = getNodeField(current, 'expression')
			if (!next) break
			current = next
			continue
		}
		break
	}
	return { expression: current, hasAsConst, hasNonConstAs }
}

export function isLiteralTrue(value: EstreeNode): boolean {
	const inspected = inspectPluxelSpecInitializer(value)
	if (inspected.hasNonConstAs) return false
	return inspected.expression.type === 'Literal' && inspected.expression.value === true
}

/** Match `<ClassExpr>[PLUXEL_SPEC].<prop>` and return `{ target, specKey, property }`. */
export function matchPluxelSpecMemberAccess<T extends ImportedName>(
	node: unknown,
	imports: ReadonlyMap<string, T>,
	visible?: (local: string) => boolean,
): Readonly<{ target: EstreeNode; specKey: EstreeNode; property: string }> | null {
	const outer = unwrapExpression(node)
	if (outer?.type !== 'MemberExpression') return null
	const property = getStaticPropertyName(outer.property, Boolean(outer.computed))
	if (!property) return null
	const inner = unwrapExpression(outer.object)
	if (inner?.type !== 'MemberExpression' || inner.computed !== true) return null
	const specKey = getNodeField(inner, 'property')
	const target = getNodeField(inner, 'object')
	if (!specKey || !target || !frameworkBinding(specKey, 'PLUXEL_SPEC', imports, visible))
		return null
	return { target, specKey, property }
}

/** Extract a static data property value from a plain ObjectExpression (ignoring spreads/computed/accessors). */
export function readPlainObjectProperty(
	objectExpr: EstreeNode,
	key: string,
): EstreeNode | undefined {
	if (objectExpr.type !== 'ObjectExpression') return undefined
	for (const raw of getNodeArrayField(objectExpr, 'properties')) {
		if (
			raw.type !== 'Property' ||
			raw.computed === true ||
			raw.kind !== 'init' ||
			raw.method === true
		)
			continue
		if (getStaticPropertyName(raw.key, false) === key)
			return getNodeField(raw, 'value') ?? undefined
	}
	return undefined
}
