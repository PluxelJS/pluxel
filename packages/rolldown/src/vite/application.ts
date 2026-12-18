import { basename } from 'node:path'
import MagicString from 'magic-string'
import { visitorKeys } from 'oxc-parser'
import type { Plugin } from 'vite'
import {
	isNodeLike,
	parseStandaloneWithLang,
	readIdentifier,
	readLiteralString,
	type AstNode,
	type EstreeNode,
} from '../compiler/ast'
import { readApplicationDeclaration, unwrapExpression } from '../compiler/deploy-env/analyze'

const query = '?pluxel-assembly'
const HOST_APP_ENTRIES = new Set([
	'@pluxel/host',
	'@pluxel/host/application',
	'@pluxel/host/embedded',
	'@pluxel/host/cloudflare',
])

type ForkAlias = Readonly<{
	aliasName: string
	baseName: string
	declId: AstNode
	baseRef: AstNode
}>

/**
 * Keep the normal ESM import order in the entry. Its sibling owns the actual
 * module body and factory, importing everything except declaration-only classes.
 * Both are Vite modules of the same physical file. Editing it invalidates both.
 */
export function applicationModules(entry: () => string | undefined): Plugin {
	let warn: (message: string) => void = (message) => console.warn(message)
	const warned = new Set<string>()
	return {
		name: 'pluxel:application-modules',
		enforce: 'post',
		configResolved(config) {
			if (config.logger?.warn) {
				warn = (message) => config.logger.warn(message)
			}
		},
		transform(code, id) {
			const file = entry()
			if (!file || (id !== file && id !== file + query)) return undefined
			// Work on JS, after preprocessors and TypeScript import elision.
			if (id !== file) {
				const prepared = this.getModuleInfo(file)?.meta.pluxelAssembly as
					| { input: string; output: NonNullable<ReturnType<typeof splitApplication>>['assembly'] }
					| undefined
				if (prepared?.input !== code) this.error('[pluxel] Application changed during evaluation')
				return prepared.output
			}
			const split = splitApplication(code, file, (name, refNode) => {
				const key = `${file}\0${name}`
				if (warned.has(key)) return
				warned.add(key)
				const { line, column } = lineColumn(code, Number(refNode.start ?? 0))
				warn(
					`[pluxel:hmr] ${name} cannot be detached for partial HMR because it is referenced at ${file}:${line}:${column}. Use import type + definePluginRef<${name}>() instead.`,
				)
			})
			if (!split) return { meta: { pluxelAssembly: null } }
			return { ...split.entry, meta: { pluxelAssembly: { input: code, output: split.assembly } } }
		},
	}
}

function lineColumn(code: string, offset: number): { line: number; column: number } {
	const before = code.slice(0, Math.max(0, offset))
	const lastNewline = before.lastIndexOf('\n')
	return {
		line: before.split('\n').length,
		column: Math.max(0, offset) - lastNewline,
	}
}

function splitApplication(
	code: string,
	id: string,
	onDegraded?: (name: string, refNode: AstNode) => void,
) {
	const ast = parseStandaloneWithLang(code, id)
	if (!ast || code.includes('__pluxelAssembly') || code.includes('__pluxelBind')) return undefined
	const unsupported = Symbol()
	let declaration
	try {
		declaration = readApplicationDeclaration({
			ast,
			code,
			id,
			error: () => {
				throw unsupported
			},
		})
	} catch (error) {
		if (error === unsupported) return undefined
		throw error
	}
	const { module, factory, fields, defaultExportBinding } = declaration
	const pluginsValue = fields.get('plugins')?.value
	const plugins = pluginsValue ? unwrapExpression(pluginsValue) : undefined
	if (factory.type !== 'ArrowFunctionExpression' || plugins?.type !== 'ArrayExpression')
		return undefined

	let defaultExportDeclId: AstNode | undefined
	let defaultExportRef: AstNode | undefined
	if (defaultExportBinding) {
		const bindingNodes = locateDefaultExportBinding(
			ast.body as unknown as AstNode[],
			defaultExportBinding,
		)
		if (!bindingNodes) return undefined
		defaultExportDeclId = bindingNodes.declId
		defaultExportRef = bindingNodes.exportRef
	}

	const forkAliases = collectFactoryForkAliases(factory, module.imports)
	const names = new Map<string, AstNode>()
	const whitelistedRefs = new Set<AstNode>()
	const whitelistedAliasRefs = new Set<AstNode>()
	const pluginOptionsObjects: AstNode[] = []
	const forkEntries: Array<{ baseName: string; baseRef?: AstNode; aliasRef?: AstNode }> = []

	for (const rawItem of plugins.elements as (AstNode | null)[]) {
		if (!rawItem || rawItem.type === 'SpreadElement') return undefined
		const item = unwrapExpression(rawItem)
		let selector: AstNode
		if (
			item.type === 'CallExpression' &&
			!item.optional &&
			isPluginHelperCall(item, module.imports)
		) {
			const args = (item.arguments as AstNode[] | undefined) ?? []
			if (args.length === 0 || args.length > 2 || args.some((arg) => arg.type === 'SpreadElement'))
				return undefined
			selector = unwrapExpression(args[0]!)
			if (args[1]) {
				const optionsObject = unwrapExpression(args[1])
				if (optionsObject.type === 'ObjectExpression') pluginOptionsObjects.push(optionsObject)
			}
		} else if (item.type === 'Identifier' || matchSafeForkCall(item)) {
			selector = item
		} else {
			return undefined
		}

		const fork = matchSafeForkCall(selector)
		if (fork) {
			const baseName = readIdentifier(fork.target)
			if (!baseName || !module.imports.has(baseName)) return undefined
			forkEntries.push({ baseName, baseRef: fork.target })
			continue
		}
		const name = readIdentifier(selector)
		if (!name) return undefined
		const alias = forkAliases.get(name)
		if (alias) {
			forkEntries.push({ baseName: alias.baseName, aliasRef: selector })
			continue
		}
		if (names.has(name) || !module.imports.has(name)) return undefined
		names.set(name, selector)
		whitelistedRefs.add(selector)
	}
	if (names.size === 0) return undefined

	for (const forkEntry of forkEntries) {
		if (!names.has(forkEntry.baseName)) return undefined
		if (forkEntry.baseRef) whitelistedRefs.add(forkEntry.baseRef)
		if (forkEntry.aliasRef) whitelistedAliasRefs.add(forkEntry.aliasRef)
	}
	for (const [aliasName, alias] of forkAliases) {
		if (!names.has(alias.baseName)) forkAliases.delete(aliasName)
	}

	const aliasBaseRefs = new Map<AstNode, ForkAlias>()
	const aliasDeclIds = new Set<AstNode>()
	for (const alias of forkAliases.values()) {
		aliasBaseRefs.set(alias.baseRef, alias)
		aliasDeclIds.add(alias.declId)
	}

	// Collect pure-identity AST slots strictly inside the factory's direct returned object literal.
	// Any reference outside these slots (or behind getters/closures/escaped aliases) remains
	// non-whitelisted and conservatively cancels partial HMR stripping.
	for (const optionsObject of pluginOptionsObjects) {
		collectDependencyOverridesWhitelist(
			optionsObject,
			names,
			forkAliases,
			whitelistedRefs,
			whitelistedAliasRefs,
		)
	}
	const policyValue = fields.get('policy')?.value
	if (policyValue) {
		const policyObject = unwrapExpression(policyValue)
		if (policyObject.type === 'ObjectExpression') {
			const providerDefaults = directPlainPropertyValue(policyObject, 'providerDefaults')
			if (providerDefaults) {
				collectTokenProviderArrayWhitelist(
					providerDefaults,
					names,
					forkAliases,
					whitelistedRefs,
					whitelistedAliasRefs,
				)
			}
		}
	}
	const externalPluginsValue = fields.get('externalPlugins')?.value
	if (externalPluginsValue) {
		const externalArray = unwrapExpression(externalPluginsValue)
		if (externalArray.type === 'ArrayExpression') {
			for (const rawEntry of externalArray.elements as (AstNode | null)[]) {
				if (!rawEntry || rawEntry.type === 'SpreadElement') continue
				const entryObject = unwrapExpression(rawEntry)
				if (entryObject.type !== 'ObjectExpression') continue
				const targetValue = directPlainPropertyValue(entryObject, 'target')
				if (targetValue) {
					collectPureIdentityRef(
						targetValue,
						names,
						forkAliases,
						whitelistedRefs,
						whitelistedAliasRefs,
					)
				}
				collectDependencyOverridesWhitelist(
					entryObject,
					names,
					forkAliases,
					whitelistedRefs,
					whitelistedAliasRefs,
				)
			}
		}
	}
	const vaultInventoryValue = fields.get('vaultInventory')?.value
	if (vaultInventoryValue) {
		const vaultArray = unwrapExpression(vaultInventoryValue)
		if (vaultArray.type === 'ArrayExpression') {
			for (const rawEntry of vaultArray.elements as (AstNode | null)[]) {
				if (!rawEntry || rawEntry.type === 'SpreadElement') continue
				const entryObject = unwrapExpression(rawEntry)
				if (entryObject.type !== 'ObjectExpression') continue
				const ownerValue = directPlainPropertyValue(entryObject, 'owner')
				if (ownerValue) {
					collectPureIdentityRef(
						ownerValue,
						names,
						forkAliases,
						whitelistedRefs,
						whitelistedAliasRefs,
					)
				}
			}
		}
	}

	const assembly = new MagicString(code)
	const entry = new MagicString(code)
	const detached = new Set(names.keys())
	const blockingRefs = new Map<string, AstNode>()
	const escapedAliases = new Map<string, AstNode>()
	let unsafe = false

	for (const statement of ast.body) {
		if (statement.type === 'ImportDeclaration') continue
		if (
			statement.type === 'ExportAllDeclaration' ||
			(statement.type === 'ExportNamedDeclaration' && statement.source)
		)
			return undefined
		walkReferenceNodes(statement as unknown as EstreeNode, (node) => {
			if (unsafe) return
			if (
				node.type === 'ImportExpression' ||
				node.type === 'MetaProperty' ||
				node.type === 'WithStatement'
			) {
				unsafe = true
				return
			}
			const name = readIdentifier(node)
			if (!name) return
			if (name === 'eval') {
				unsafe = true
				return
			}
			if (
				defaultExportBinding &&
				name === defaultExportBinding &&
				node !== defaultExportDeclId &&
				node !== defaultExportRef
			) {
				unsafe = true
				return
			}
			if (
				forkAliases.has(name) &&
				!aliasDeclIds.has(node) &&
				!whitelistedAliasRefs.has(node) &&
				!escapedAliases.has(name)
			) {
				escapedAliases.set(name, node)
			}
			if (
				names.has(name) &&
				!whitelistedRefs.has(node) &&
				!aliasBaseRefs.has(node) &&
				!blockingRefs.has(name)
			) {
				blockingRefs.set(name, node)
			}
		})
		if (unsafe) return undefined
		entry.remove(statement.start, statement.end)
	}

	for (const [aliasName, escapeNode] of escapedAliases) {
		const baseName = forkAliases.get(aliasName)!.baseName
		if (!blockingRefs.has(baseName)) blockingRefs.set(baseName, escapeNode)
	}
	for (const [name, refNode] of blockingRefs) {
		detached.delete(name)
		onDegraded?.(name, refNode)
	}
	if (detached.size === 0) return undefined

	// A mixed import still depends on this module. Keep it intact, including
	// aliases and import attributes, instead of rewriting individual specifiers.
	for (const statement of ast.body) {
		if (statement.type !== 'ImportDeclaration' || statement.specifiers.length === 0) continue
		if (
			statement.importKind !== 'type' &&
			statement.specifiers.every(
				(spec) => spec.type === 'ImportSpecifier' && detached.has(spec.local.name),
			)
		) {
			assembly.remove(statement.start, statement.end)
		} else {
			for (const spec of statement.specifiers) detached.delete(spec.local.name)
		}
	}
	if (detached.size === 0) return undefined
	const params = factory.params as AstNode[]
	const body = factory.body as AstNode
	// A strict directive forbids a destructuring parameter, even inside an ES module.
	if (body.type === 'BlockStatement' && (body.body as AstNode[])[0]?.directive === 'use strict')
		return undefined
	const args = [...names.keys()]
	// Host compares the entire ordered catalog. Leave holes for bindings owned
	// by the assembly so only declaration-only imports become parameters.
	const slots = args.map((name) => (detached.has(name) ? name : '')).join(',')
	const original = params.map((param) => code.slice(Number(param.start), Number(param.end)))
	// Bind as a parameter, not an enclosing closure that would pin the initial constructors.
	const signature = [`[${slots}]`, ...original].join(',')
	const prefix = `${factory.async ? 'async ' : ''}(${signature}) => `
	const expression = body.type === 'ObjectExpression'
	assembly.overwrite(Number(factory.start), Number(body.start), prefix + (expression ? '(' : ''))
	if (expression) assembly.appendLeft(Number(body.end), ')')
	const source = JSON.stringify('./' + basename(id) + query)
	entry.append(`
import __pluxelAssembly from ${source}
export * from ${source}
import { bindViteApplication as __pluxelBind } from '@pluxel/host/internal'
export default __pluxelBind(__pluxelAssembly, [${args.join(',')}])
`)
	const output = (result: MagicString) => ({
		code: result.toString(),
		map: result.generateMap({ hires: true }),
	})
	return { entry: output(entry), assembly: output(assembly) }
}

function locateDefaultExportBinding(
	statements: readonly AstNode[],
	bindingName: string,
): { declId: AstNode; exportRef: AstNode } | undefined {
	let declId: AstNode | undefined
	let exportRef: AstNode | undefined
	for (const statement of statements) {
		if (statement.type === 'ExportNamedDeclaration') {
			const decl = statement.declaration as AstNode | undefined
			if (decl?.type === 'VariableDeclaration') {
				for (const item of (decl.declarations as AstNode[] | undefined) ?? []) {
					if (readIdentifier(item.id) === bindingName) return undefined
				}
			}
			for (const spec of (statement.specifiers as AstNode[] | undefined) ?? []) {
				if (readIdentifier(spec.local) === bindingName) return undefined
			}
		} else if (statement.type === 'VariableDeclaration' && statement.kind === 'const') {
			for (const item of (statement.declarations as AstNode[] | undefined) ?? []) {
				if (readIdentifier(item.id) === bindingName) {
					if (declId) return undefined
					declId = item.id as AstNode
				}
			}
		} else if (statement.type === 'ExportDefaultDeclaration') {
			const unwrapped = unwrapExpression(statement.declaration as AstNode)
			if (readIdentifier(unwrapped) === bindingName) exportRef = unwrapped
		}
	}
	return declId && exportRef ? { declId, exportRef } : undefined
}

function isPluginHelperCall(
	call: AstNode,
	imports: ReadonlyMap<string, { source: string; imported: string; namespace: boolean }>,
): boolean {
	const callee = unwrapExpression(call.callee as AstNode)
	if (callee.type === 'Identifier') {
		const helper = imports.get(readIdentifier(callee) ?? '')
		return Boolean(
			helper &&
			!helper.namespace &&
			HOST_APP_ENTRIES.has(helper.source) &&
			helper.imported === 'plugin',
		)
	}
	if (callee.type === 'MemberExpression' && !callee.computed && !callee.optional) {
		const helper = imports.get(readIdentifier(unwrapExpression(callee.object as AstNode)) ?? '')
		return Boolean(
			helper &&
			helper.namespace &&
			HOST_APP_ENTRIES.has(helper.source) &&
			readIdentifier(callee.property) === 'plugin',
		)
	}
	return false
}

function matchSafeForkCall(node: AstNode): { target: AstNode } | undefined {
	if (node.type !== 'CallExpression' || node.optional === true) return undefined
	const callee = unwrapExpression(node.callee as AstNode)
	if (callee.type !== 'MemberExpression' || callee.computed === true || callee.optional === true)
		return undefined
	if (readIdentifier(callee.property) !== 'fork') return undefined
	const args = (node.arguments as AstNode[] | undefined) ?? []
	if (args.length !== 1 || !args[0] || args[0].type === 'SpreadElement') return undefined
	return { target: unwrapExpression(callee.object as AstNode) }
}

function collectFactoryForkAliases(
	factory: AstNode,
	imports: ReadonlyMap<string, { source: string; imported: string; namespace: boolean }>,
): Map<string, ForkAlias> {
	const aliases = new Map<string, ForkAlias>()
	const body = factory.body as AstNode | undefined
	if (body?.type !== 'BlockStatement') return aliases
	for (const rawStmt of (body.body as AstNode[] | undefined) ?? []) {
		if (rawStmt.type !== 'VariableDeclaration' || rawStmt.kind !== 'const') continue
		for (const decl of (rawStmt.declarations as AstNode[] | undefined) ?? []) {
			const idNode = decl.id as AstNode | undefined
			const aliasName = readIdentifier(idNode)
			const init = decl.init as AstNode | undefined
			if (!idNode || !aliasName || !init) continue
			const fork = matchSafeForkCall(unwrapExpression(init))
			if (!fork) continue
			const baseName = readIdentifier(fork.target)
			if (!baseName || baseName === aliasName || !imports.has(baseName)) continue
			aliases.set(aliasName, { aliasName, baseName, declId: idNode, baseRef: fork.target })
		}
	}
	return aliases
}

function walkReferenceNodes(node: EstreeNode, enter: (node: EstreeNode) => void): void {
	enter(node)
	switch (node.type) {
		case 'Property':
			if (node.computed === true && isNodeLike(node.key)) walkReferenceNodes(node.key, enter)
			if (isNodeLike(node.value)) walkReferenceNodes(node.value, enter)
			return
		case 'MemberExpression':
			if (isNodeLike(node.object)) walkReferenceNodes(node.object, enter)
			if (node.computed === true && isNodeLike(node.property))
				walkReferenceNodes(node.property, enter)
			return
		case 'MethodDefinition':
		case 'PropertyDefinition':
		case 'AccessorProperty':
			if (node.computed === true && isNodeLike(node.key)) walkReferenceNodes(node.key, enter)
			if (isNodeLike(node.value)) walkReferenceNodes(node.value, enter)
			return
		case 'ExportSpecifier':
			if (isNodeLike(node.local)) walkReferenceNodes(node.local, enter)
			return
		case 'LabeledStatement':
			if (isNodeLike(node.body)) walkReferenceNodes(node.body, enter)
			return
		case 'BreakStatement':
		case 'ContinueStatement':
			return
	}
	const keys = visitorKeys[node.type]
	if (!keys) return
	for (const key of keys) {
		const value = node[key]
		if (Array.isArray(value)) {
			for (const child of value) {
				if (isNodeLike(child)) walkReferenceNodes(child, enter)
			}
		} else if (isNodeLike(value)) {
			walkReferenceNodes(value, enter)
		}
	}
}

function directPlainPropertyValue(objectNode: AstNode, key: string): AstNode | undefined {
	if (objectNode.type !== 'ObjectExpression') return undefined
	for (const rawProp of (objectNode.properties as AstNode[] | undefined) ?? []) {
		if (
			rawProp.type !== 'Property' ||
			rawProp.computed === true ||
			rawProp.kind !== 'init' ||
			rawProp.method === true
		)
			continue
		const name = readIdentifier(rawProp.key) ?? readLiteralString(rawProp.key)
		if (name === key) return rawProp.value as AstNode | undefined
	}
	return undefined
}

function collectDependencyOverridesWhitelist(
	containerObject: AstNode,
	names: ReadonlyMap<string, AstNode>,
	forkAliases: ReadonlyMap<string, ForkAlias>,
	whitelistedRefs: Set<AstNode>,
	whitelistedAliasRefs: Set<AstNode>,
): void {
	const overrides = directPlainPropertyValue(containerObject, 'dependencyOverrides')
	if (overrides) {
		collectTokenProviderArrayWhitelist(
			overrides,
			names,
			forkAliases,
			whitelistedRefs,
			whitelistedAliasRefs,
		)
	}
}

function collectTokenProviderArrayWhitelist(
	arrayValue: AstNode,
	names: ReadonlyMap<string, AstNode>,
	forkAliases: ReadonlyMap<string, ForkAlias>,
	whitelistedRefs: Set<AstNode>,
	whitelistedAliasRefs: Set<AstNode>,
): void {
	const array = unwrapExpression(arrayValue)
	if (array.type !== 'ArrayExpression') return
	for (const rawItem of (array.elements as (AstNode | null)[] | undefined) ?? []) {
		if (!rawItem || rawItem.type === 'SpreadElement') continue
		const itemObject = unwrapExpression(rawItem)
		if (itemObject.type !== 'ObjectExpression') continue
		const tokenValue = directPlainPropertyValue(itemObject, 'token')
		if (tokenValue) {
			collectPureIdentityRef(tokenValue, names, forkAliases, whitelistedRefs, whitelistedAliasRefs)
		}
		const providerValue = directPlainPropertyValue(itemObject, 'provider')
		if (providerValue) {
			collectPureIdentityRef(
				providerValue,
				names,
				forkAliases,
				whitelistedRefs,
				whitelistedAliasRefs,
			)
		}
	}
}

function collectPureIdentityRef(
	expression: AstNode,
	names: ReadonlyMap<string, AstNode>,
	forkAliases: ReadonlyMap<string, ForkAlias>,
	whitelistedRefs: Set<AstNode>,
	whitelistedAliasRefs: Set<AstNode>,
): void {
	const node = unwrapExpression(expression)
	if (node.type === 'Identifier') {
		const name = readIdentifier(node)
		if (name && names.has(name)) whitelistedRefs.add(node)
		else if (name && forkAliases.has(name)) whitelistedAliasRefs.add(node)
		return
	}
	if (node.type !== 'CallExpression' || node.optional === true) return
	const callee = unwrapExpression(node.callee as AstNode)
	if (callee.type !== 'MemberExpression' || callee.computed === true || callee.optional === true)
		return
	const method = readIdentifier(callee.property)
	const args = (node.arguments as AstNode[] | undefined) ?? []
	const receiver = unwrapExpression(callee.object as AstNode)
	if ((method === 'definitionAddress' || method === 'nodeAddress') && args.length === 0) {
		collectPureIdentityBaseOrFork(
			receiver,
			names,
			forkAliases,
			whitelistedRefs,
			whitelistedAliasRefs,
		)
		return
	}
	if (method === 'fork' && args.length === 1 && args[0]?.type !== 'SpreadElement') {
		const name = readIdentifier(receiver)
		if (name && names.has(name)) whitelistedRefs.add(receiver)
	}
}

function collectPureIdentityBaseOrFork(
	receiver: AstNode,
	names: ReadonlyMap<string, AstNode>,
	forkAliases: ReadonlyMap<string, ForkAlias>,
	whitelistedRefs: Set<AstNode>,
	whitelistedAliasRefs: Set<AstNode>,
): void {
	if (receiver.type === 'Identifier') {
		const name = readIdentifier(receiver)
		if (name && names.has(name)) whitelistedRefs.add(receiver)
		else if (name && forkAliases.has(name)) whitelistedAliasRefs.add(receiver)
		return
	}
	const fork = matchSafeForkCall(receiver)
	if (fork) {
		const name = readIdentifier(fork.target)
		if (name && names.has(name)) whitelistedRefs.add(fork.target)
	}
}
