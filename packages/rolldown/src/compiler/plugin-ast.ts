import { bindingNames, blockBindings, factoryBindings } from './config-scope.ts'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	readIdentifier,
	unwrapExpression,
	visitAst,
	type EstreeNode,
	type VisitorKeys,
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

export interface ModuleBindings {
	imports: ReadonlyMap<string, Binding>
	classes: readonly EstreeNode[]
	classSet: ReadonlySet<EstreeNode>
	classesByName: ReadonlyMap<string, EstreeNode>
	constants: ReadonlyMap<string, EstreeNode>
	locals: ReadonlySet<string>
	exportedLocals: ReadonlySet<string>
}

const moduleBindings = new WeakMap<EstreeNode, ModuleBindings>()

export function indexModule(program: EstreeNode): ModuleBindings {
	const cached = moduleBindings.get(program)
	if (cached) return cached
	const imports = new Map<string, Binding>()
	const classes: EstreeNode[] = []
	const classesByName = new Map<string, EstreeNode>()
	const constants = new Map<string, EstreeNode>()
	const locals = new Set<string>()
	const exportedLocals = new Set<string>()
	for (const statement of getNodeArrayField(program, 'body')) {
		const isExportNamed =
			statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type'
		const isExportDefault = statement.type === 'ExportDefaultDeclaration'
		const declaration =
			statement.type === 'ExportNamedDeclaration' || isExportDefault
				? getNodeField(statement, 'declaration')
				: statement
		if (isExportNamed && !getNodeField(statement, 'source')) {
			for (const spec of getNodeArrayField(statement, 'specifiers')) {
				if (spec.exportKind === 'type') continue
				const local = getStaticPropertyName(spec.local)
				if (local) exportedLocals.add(local)
			}
		} else if (isExportDefault && declaration) {
			const name =
				declaration.type === 'ClassDeclaration'
					? getStaticPropertyName(declaration.id)
					: getStaticPropertyName(unwrapExpression(declaration))
			if (name) exportedLocals.add(name)
		}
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
			const name = getStaticPropertyName(declaration.id)
			if (name) {
				classesByName.set(name, declaration)
				if (isExportNamed || isExportDefault) exportedLocals.add(name)
			}
			bindingNames(getNodeField(declaration, 'id') ?? undefined, locals)
		} else if (declaration.type === 'VariableDeclaration') {
			// Ambient declarations describe an existing global and emit no binding.
			if (declaration.declare) continue
			for (const item of getNodeArrayField(declaration, 'declarations')) {
				const id = getNodeField(item, 'id')
				bindingNames(id ?? undefined, locals)
				const name = getStaticPropertyName(id)
				if (name && isExportNamed) exportedLocals.add(name)
				if (declaration.kind === 'const' && name && isNodeLike(item.init))
					constants.set(name, item.init)
			}
		} else if (
			declaration.type === 'FunctionDeclaration' ||
			(declaration.type === 'TSImportEqualsDeclaration' && declaration.importKind !== 'type')
		) {
			const id = getNodeField(declaration, 'id')
			bindingNames(id ?? undefined, locals)
			const name = getStaticPropertyName(id)
			if (name && (isExportNamed || isExportDefault)) exportedLocals.add(name)
		}
	}
	const index: ModuleBindings = {
		imports,
		classes,
		classSet: new Set(classes),
		classesByName,
		constants,
		locals,
		exportedLocals,
	}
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
// Native repairs and Oxlint use the same lexical binding inventory.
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

const TS_VALUE_WRAPPER_TYPES = new Set([
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
	'TSNonNullExpression',
	'TSInstantiationExpression',
	'TSParameterProperty',
	'TSEnumDeclaration',
])

function findOwnNamedMembers(classNode: EstreeNode, name: string): EstreeNode[] {
	const body = getNodeField(classNode, 'body')
	if (!body) return []
	const found: EstreeNode[] = []
	for (const member of getNodeArrayField(body, 'body')) {
		if (
			member.type !== 'PropertyDefinition' &&
			member.type !== 'AccessorProperty' &&
			member.type !== 'MethodDefinition'
		)
			continue
		if (member.type === 'MethodDefinition' && member.kind === 'constructor') continue
		const key = getNodeField(member, 'key')
		if (!key || key.type === 'PrivateIdentifier') continue
		if (getStaticPropertyName(key, Boolean(member.computed)) === name) found.push(member)
	}
	return found
}

/** Own class members named `forkable` (excluding `#private`). Does not inspect superclasses. */
export function findForkableMembers(classNode: EstreeNode): EstreeNode[] {
	return findOwnNamedMembers(classNode, 'forkable')
}

/** Own class members named `$spec` (excluding `#private`). Does not inspect superclasses. */
export function findDollarSpecMembers(classNode: EstreeNode): EstreeNode[] {
	return findOwnNamedMembers(classNode, '$spec')
}

/** Match a runtime `MemberExpression` accessing `.$spec` or `['$spec']` (never type-level queries). */
export function isDollarSpecMemberAccess(node: unknown): node is EstreeNode {
	if (!isNodeLike(node) || node.type !== 'MemberExpression') return false
	const property = getNodeField(node, 'property')
	if (!property || property.type === 'PrivateIdentifier') return false
	return getStaticPropertyName(property, Boolean(node.computed)) === '$spec'
}

/** Whether a node sits inside a pure TypeScript type-only AST branch. */
export function isInsideTypeOnlyBranch(ancestors: readonly EstreeNode[]): boolean {
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const ancestor = ancestors[index]!
		if (ancestor.type.startsWith('TS') && !TS_VALUE_WRAPPER_TYPES.has(ancestor.type)) return true
		if (ancestor.type === 'PropertyDefinition' && ancestor.declare === true) return true
	}
	return false
}

/** Find runtime value reads/writes of `.$spec` in an ESTree subtree, skipping type-only branches. */
export function findDollarSpecValueReads(root: EstreeNode, keysByType: VisitorKeys): EstreeNode[] {
	const found: EstreeNode[] = []
	const visit = (node: EstreeNode): void => {
		if (node.type.startsWith('TS') && !TS_VALUE_WRAPPER_TYPES.has(node.type)) return
		if (node.type === 'PropertyDefinition' && node.declare === true) return
		if (isDollarSpecMemberAccess(node)) found.push(node)
		const keys = keysByType[node.type]
		if (!keys) return
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const child of value) {
					if (isNodeLike(child)) visit(child)
				}
			} else if (isNodeLike(value)) {
				visit(value)
			}
		}
	}
	visit(root)
	return found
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

type PluginInheritance = Readonly<{
	markedHierarchy: ReadonlySet<EstreeNode>
	abstractBases: ReadonlyMap<string, Binding>
}>

const inheritanceByProgram = new WeakMap<EstreeNode, PluginInheritance>()

/** Trace marked classes up to local parents and abstract BasePlugin tokens down to their children. */
export function pluginInheritance(program: EstreeNode): PluginInheritance {
	const cached = inheritanceByProgram.get(program)
	if (cached) return cached
	const { classesByName } = indexModule(program)
	const markedHierarchy = new Set<EstreeNode>()
	const abstractBases = new Map<string, Binding>()
	const abstractChildren = new Map<string, string[]>()
	for (const [name, cls] of classesByName) {
		const { marker, base } = pluginClassBindings(program, cls, [])
		if (marker) markedHierarchy.add(cls)
		if (!cls.abstract) continue
		if (base) {
			abstractBases.set(name, base)
			continue
		}
		const parent = readIdentifier(cls.superClass)
		if (!parent) continue
		const children = abstractChildren.get(parent)
		if (children) children.push(name)
		else abstractChildren.set(parent, [name])
	}
	for (const cls of markedHierarchy) {
		const name = readIdentifier(cls.superClass)
		const parent = name && classesByName.get(name)
		if (parent) markedHierarchy.add(parent)
	}
	for (const [name, base] of abstractBases) {
		for (const child of abstractChildren.get(name) ?? []) abstractBases.set(child, base)
	}
	const result = { markedHierarchy, abstractBases }
	inheritanceByProgram.set(program, result)
	return result
}

export function localAbstractPluginBase(
	program: EstreeNode,
	classNode: EstreeNode,
): Readonly<{ tokenName: string; base: Binding }> | undefined {
	const tokenName = readIdentifier(classNode.superClass)
	if (!tokenName) return undefined
	const base = pluginInheritance(program).abstractBases.get(tokenName)
	return base ? { tokenName, base } : undefined
}

/** Lint also checks concrete subclasses of local abstract tokens before a marker is added. */
export function participatesInPluginInheritance(
	program: EstreeNode,
	classNode: EstreeNode,
): boolean {
	const { marker, base } = pluginClassBindings(program, classNode, [])
	return Boolean(
		marker ||
		base ||
		localAbstractPluginBase(program, classNode) ||
		pluginInheritance(program).markedHierarchy.has(classNode),
	)
}

function isDeclarationIdentifier(
	node: EstreeNode,
	parent: EstreeNode | undefined,
	grandParent: EstreeNode | undefined,
): boolean {
	if (!parent) return false
	switch (parent.type) {
		case 'ImportSpecifier':
		case 'ImportDefaultSpecifier':
		case 'ImportNamespaceSpecifier':
		case 'LabeledStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
		case 'TSTypeParameter':
		case 'TSEnumMember':
			return true
		case 'TSQualifiedName':
			return parent.right === node
		case 'VariableDeclarator':
		case 'FunctionDeclaration':
		case 'FunctionExpression':
		case 'ClassDeclaration':
		case 'ClassExpression':
		case 'TSInterfaceDeclaration':
		case 'TSTypeAliasDeclaration':
		case 'TSEnumDeclaration':
		case 'TSModuleDeclaration':
		case 'TSImportEqualsDeclaration':
			return parent.id === node
		case 'CatchClause':
			return parent.param === node
		case 'MemberExpression':
			return parent.computed !== true && parent.property === node
		case 'Property':
			if (
				parent.computed !== true &&
				parent.key === node &&
				(!parent.shorthand || grandParent?.type === 'ObjectPattern')
			)
				return true
			return false
		case 'PropertyDefinition':
		case 'MethodDefinition':
		case 'AccessorProperty':
		case 'TSPropertySignature':
		case 'TSMethodSignature':
			return parent.computed !== true && parent.key === node
		case 'ExportSpecifier':
			return parent.exported === node && parent.local !== node
		default:
			break
	}
	// Function / method / arrow / TS function type parameter names.
	if (
		(parent.type === 'FunctionDeclaration' ||
			parent.type === 'FunctionExpression' ||
			parent.type === 'ArrowFunctionExpression' ||
			parent.type === 'TSFunctionType' ||
			parent.type === 'TSConstructorType' ||
			parent.type === 'TSCallSignatureDeclaration' ||
			parent.type === 'TSConstructSignatureDeclaration' ||
			parent.type === 'TSMethodSignature' ||
			parent.type === 'TSDeclareFunction' ||
			parent.type === 'TSEmptyBodyFunctionExpression') &&
		Array.isArray(parent.params) &&
		parent.params.includes(node)
	) {
		return true
	}
	if (parent.type === 'TSParameterProperty' && parent.parameter === node) return true
	return false
}

function isPatternBindingIdentifier(ancestors: readonly EstreeNode[], node: EstreeNode): boolean {
	let current = node
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const parent = ancestors[index]!
		if (
			parent.type === 'ObjectPattern' ||
			parent.type === 'ArrayPattern' ||
			parent.type === 'RestElement'
		) {
			current = parent
			continue
		}
		if (parent.type === 'Property' && parent.value === current) {
			const grand = ancestors[index - 1]
			if (grand?.type === 'ObjectPattern') {
				current = parent
				continue
			}
			return false
		}
		if (parent.type === 'AssignmentPattern' && parent.left === current) {
			current = parent
			continue
		}
		return (
			(parent.type === 'VariableDeclarator' && parent.id === current) ||
			(parent.type === 'CatchClause' && parent.param === current) ||
			(parent.type === 'TSParameterProperty' && parent.parameter === current) ||
			(Array.isArray(parent.params) && parent.params.includes(current))
		)
	}
	return false
}

function isPureTypeReferencePosition(ancestors: readonly EstreeNode[], node: EstreeNode): boolean {
	let current = node
	let index = ancestors.length - 1
	while (index >= 0) {
		const parent = ancestors[index]!
		if (parent.type === 'TSQualifiedName' && parent.left === current) {
			current = parent
			index--
			continue
		}
		break
	}
	const parent = index >= 0 ? ancestors[index] : undefined
	if (!parent) return false
	if (parent.type === 'TSTypeReference' && parent.typeName === current) return true
	if (parent.type === 'TSTypeQuery' && parent.exprName === current) return true
	if (
		(parent.type === 'TSInterfaceHeritage' || parent.type === 'TSClassImplements') &&
		parent.expression === current
	)
		return true
	if (parent.type === 'ExportSpecifier' && parent.local === current) {
		const grand = index >= 1 ? ancestors[index - 1] : undefined
		return parent.exportKind === 'type' || grand?.exportKind === 'type'
	}
	return false
}

type ModuleReferences = Readonly<{
	valueNames: ReadonlySet<string>
	decoratedClasses: ReadonlySet<string>
	pluginNameAvailable: boolean
}>

const referencesByProgram = new WeakMap<EstreeNode, ModuleReferences>()

/** Compute the evidence needed for import edits in one scan, only for files with a repair candidate. */
export function inspectModuleBindingReferences(
	program: EstreeNode,
	keys: VisitorKeys,
): ModuleReferences {
	const cached = referencesByProgram.get(program)
	if (cached) return cached
	const { imports, locals, classesByName } = indexModule(program)
	const valueNames = new Set<string>()
	const decoratedClasses = new Set<string>()
	let pluginNameAvailable = !imports.has('Plugin') && !locals.has('Plugin')
	const ancestors: EstreeNode[] = []
	visitAst(program, keys, ancestors, (node) => {
		const jsx = node.type === 'JSXIdentifier'
		if (!jsx && node.type !== 'Identifier') return
		const name = node.name
		if (
			typeof name !== 'string' ||
			(name !== 'Plugin' && !imports.has(name) && !classesByName.has(name))
		)
			return
		const parent = ancestors.at(-1)
		if (jsx) {
			// JSX element names and the root of <UI.Widget /> use runtime bindings.
			if (
				parent?.type === 'JSXMemberExpression'
					? parent.object !== node
					: parent?.type !== 'JSXOpeningElement' || parent.name !== node || /^[a-z]/.test(name)
			)
				return
		} else if (
			isDeclarationIdentifier(node, parent, ancestors.at(-2)) ||
			isPatternBindingIdentifier(ancestors, node)
		)
			return
		if (!isModuleBindingVisible(name, ancestors)) return
		if (name === 'Plugin') pluginNameAvailable = false
		if (!jsx && isPureTypeReferencePosition(ancestors, node)) return
		valueNames.add(name)
		if (parent?.type === 'CallExpression' && getNodeArrayField(parent, 'arguments')[0] === node) {
			const factory = getNodeField(parent, 'callee')
			if (
				factory?.type === 'CallExpression' &&
				frameworkBinding(getNodeField(factory, 'callee'), 'Plugin', imports)
			)
				decoratedClasses.add(name)
		}
	})
	const result = { valueNames, decoratedClasses, pluginNameAvailable }
	referencesByProgram.set(program, result)
	return result
}
