import { visitorKeys } from 'oxc-parser'
import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	isNodeLike,
	nodeSpan,
	readIdentifier,
	readStaticString,
	unwrapExpression,
	type EstreeNode,
} from './ast.ts'
import { factoryBindings } from './config-scope.ts'
import {
	indexModule,
	isModuleBindingVisible,
	readPlainObjectProperty,
	type Binding,
	type ModuleBindings,
} from './plugin-ast.ts'

export const PORTABLE_HOST_APP_SOURCES: ReadonlySet<string> = new Set([
	'@pluxel/host/application',
	'@pluxel/host/embedded',
	'@pluxel/host/cloudflare',
])

export const HOST_APP_SOURCES: ReadonlySet<string> = new Set([
	'@pluxel/host',
	...PORTABLE_HOST_APP_SOURCES,
])

export type HostImportBinding = Readonly<{
	source: string
	imported: string
}>

function resolveHostImportBinding(
	callee: EstreeNode | null,
	imports: ReadonlyMap<string, Binding>,
): HostImportBinding | undefined {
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
	if (callee.type === 'MemberExpression' && callee.computed !== true && callee.optional !== true) {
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
	const resolved = resolveHostImportBinding(callee, imports)
	if (!resolved) return false
	if (resolved.source === '@pluxel/host') return resolved.imported === 'defineHostApplication'
	return PORTABLE_HOST_APP_SOURCES.has(resolved.source) && resolved.imported === 'defineApplication'
}

function isPluginHelperCall(
	callee: EstreeNode | null,
	imports: ReadonlyMap<string, Binding>,
): boolean {
	return resolveHostImportBinding(callee, imports)?.imported === 'plugin'
}

export function matchSafeForkCall(
	node: EstreeNode | null,
): Readonly<{ target: EstreeNode; forkIdArg: EstreeNode }> | undefined {
	if (!node || node.type !== 'CallExpression' || node.optional === true) return undefined
	const callee = unwrapExpression(node.callee)
	if (
		!callee ||
		callee.type !== 'MemberExpression' ||
		callee.computed === true ||
		callee.optional === true
	)
		return undefined
	if (getStaticPropertyName(callee.property, false) !== 'fork') return undefined
	const args = getNodeArrayField(node, 'arguments')
	if (args.length !== 1 || !args[0] || args[0].type === 'SpreadElement') return undefined
	const target = unwrapExpression(callee.object)
	if (!target) return undefined
	return { target, forkIdArg: args[0] }
}

function collectFactoryConstants(factory: EstreeNode): ReadonlyMap<string, EstreeNode> {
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

type Scope = Readonly<{
	imports: ReadonlyMap<string, Binding>
	constants: ReadonlyMap<string, EstreeNode>
	shadowed: ReadonlySet<string>
}>

type ApplicationDeclarationSite = Scope &
	Readonly<{
		plugins: readonly ParsedPluginEntry[]
		externalPlugins: readonly EstreeNode[]
	}>

const applications = new WeakMap<EstreeNode, ApplicationDeclarationSite>()

export function importsApplicationFactory({ imports }: ModuleBindings): boolean {
	for (const binding of imports.values()) {
		if (binding.typeOnly || !HOST_APP_SOURCES.has(binding.source)) continue
		if (
			binding.namespace ||
			binding.imported ===
				(binding.source === '@pluxel/host' ? 'defineHostApplication' : 'defineApplication')
		)
			return true
	}
	return false
}

/** Find all unshadowed `defineApplication(...)` and `defineHostApplication(...)` calls in a module AST. */
export function findApplicationFactoryCalls(
	program: EstreeNode,
): Array<{ readonly start: number; readonly end: number }> {
	const module = indexModule(program)
	if (!importsApplicationFactory(module)) return []
	const matches: Array<{ readonly start: number; readonly end: number }> = []
	const ancestors: EstreeNode[] = []

	const walk = (node: EstreeNode): void => {
		if (node.type === 'CallExpression' && node.optional !== true) {
			const callee = unwrapExpression(node.callee)
			if (callee && isApplicationFactoryCall(callee, module.imports)) {
				const local = readIdentifier(callee.type === 'MemberExpression' ? callee.object : callee)
				if (local && isModuleBindingVisible(local, ancestors)) {
					const [start, end] = nodeSpan(node)
					matches.push({ start, end })
				}
			}
		}
		const keys = visitorKeys[node.type]
		if (!keys) return
		ancestors.push(node)
		for (const key of keys) {
			const value = node[key]
			if (Array.isArray(value)) {
				for (const item of value) {
					if (isNodeLike(item)) walk(item)
				}
			} else if (isNodeLike(value)) {
				walk(value)
			}
		}
		ancestors.pop()
	}

	walk(program)
	return matches
}

export function resolveApplicationConstant(raw: unknown, scope: Scope): EstreeNode | null {
	let current = unwrapExpression(raw)
	const seen = new Set<string>()
	while (current?.type === 'Identifier' && typeof current.name === 'string') {
		if (seen.has(current.name)) return null
		seen.add(current.name)
		const value = scope.constants.get(current.name)
		if (!value) return scope.shadowed.has(current.name) ? null : current
		current = unwrapExpression(value)
	}
	return current
}

/** Both application rules consume these facts during the checker's existing call traversal. */
export function readApplicationSite(
	call: EstreeNode,
	module: ModuleBindings,
	ancestors: readonly EstreeNode[],
): ApplicationDeclarationSite | undefined {
	const cached = applications.get(call)
	if (cached) return cached
	const callee = unwrapExpression(call.callee)
	if (!callee || call.optional === true || !isApplicationFactoryCall(callee, module.imports))
		return undefined
	const local = readIdentifier(callee.type === 'MemberExpression' ? callee.object : callee)
	if (!local || !isModuleBindingVisible(local, ancestors)) return undefined
	const args = getNodeArrayField(call, 'arguments')
	const factory = args.length === 1 ? unwrapExpression(args[0]) : null
	if (
		!factory ||
		(factory.type !== 'ArrowFunctionExpression' && factory.type !== 'FunctionExpression')
	)
		return undefined
	const appObject = extractReturnedApplicationObject(factory)
	if (!appObject) return undefined
	const shadowed = factoryBindings(factory)
	// A nested factory can close over a parameter or a local that hides a module binding.
	for (const name of module.imports.keys())
		if (!isModuleBindingVisible(name, ancestors)) shadowed.add(name)
	for (const name of module.locals) if (!isModuleBindingVisible(name, ancestors)) shadowed.add(name)
	const imports = new Map(module.imports)
	const constants = new Map(module.constants)
	for (const name of shadowed) {
		imports.delete(name)
		constants.delete(name)
	}
	for (const [name, value] of collectFactoryConstants(factory)) constants.set(name, value)
	const scope = { imports, constants, shadowed }
	const entries = (key: string) => {
		const array = resolveApplicationConstant(readPlainObjectProperty(appObject, key), scope)
		return array?.type === 'ArrayExpression' ? getNodeArrayField(array, 'elements') : []
	}
	const site = {
		...scope,
		plugins: entries('plugins').map((element) => parsePluginEntry(element, scope)),
		externalPlugins: entries('externalPlugins'),
	}
	applications.set(call, site)
	return site
}

type ParsedPluginEntry =
	| Readonly<{ kind: 'default'; baseName: string; node: EstreeNode; options?: EstreeNode }>
	| Readonly<{
			kind: 'fork'
			baseName: string
			forkId?: string
			forkIdArg: EstreeNode
			node: EstreeNode
			options?: EstreeNode
	  }>
	| Readonly<{ kind: 'bare-object'; node: EstreeNode }>
	| Readonly<{ kind: 'unknown'; node: EstreeNode; options?: EstreeNode }>

function parsePluginEntry(node: EstreeNode, scope: Scope): ParsedPluginEntry {
	const item = resolveApplicationConstant(node, scope)
	if (!item) return { kind: 'unknown', node }
	if (
		item.type === 'ObjectExpression' &&
		(readPlainObjectProperty(item, 'plugin') || readPlainObjectProperty(item, 'target'))
	)
		return { kind: 'bare-object', node }
	let selector: EstreeNode | null = item
	let options: EstreeNode | undefined
	if (
		item.type === 'CallExpression' &&
		item.optional !== true &&
		isPluginHelperCall(unwrapExpression(item.callee), scope.imports)
	) {
		const args = getNodeArrayField(item, 'arguments')
		selector = resolveApplicationConstant(args[0], scope)
		const opts = resolveApplicationConstant(args[1], scope)
		if (opts?.type === 'ObjectExpression') options = opts
	}
	const fork = matchSafeForkCall(selector)
	const baseName = readIdentifier(fork ? resolveApplicationConstant(fork.target, scope) : selector)
	if (!baseName) return { kind: 'unknown', node, options }
	if (!fork) return { kind: 'default', baseName, node, options }
	return {
		kind: 'fork',
		baseName,
		node,
		options,
		forkIdArg: fork.forkIdArg,
		forkId: readStaticString(resolveApplicationConstant(fork.forkIdArg, scope)),
	}
}
