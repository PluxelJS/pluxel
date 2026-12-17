import { basename } from 'node:path'
import MagicString from 'magic-string'
import type { Plugin } from 'vite'
import {
	parseStandaloneWithLang,
	readIdentifier,
	readLiteralString,
	walkAst,
	type AstNode,
} from '../compiler/ast'
import { readApplicationDeclaration, unwrapExpression } from '../compiler/deploy-env/analyze'

const query = '?pluxel-assembly'
const HOST_APP_ENTRIES = new Set([
	'@pluxel/host',
	'@pluxel/host/application',
	'@pluxel/host/embedded',
	'@pluxel/host/cloudflare',
])

/**
 * Keep the normal ESM import order in the entry. Its sibling owns the actual
 * module body and factory, importing everything except declaration-only classes.
 * Both are Vite modules of the same physical file. Editing it invalidates both.
 */
export function applicationModules(entry: () => string | undefined): Plugin {
	return {
		name: 'pluxel:application-modules',
		enforce: 'post',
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
			const split = splitApplication(code, file)
			if (!split) return { meta: { pluxelAssembly: null } }
			return { ...split.entry, meta: { pluxelAssembly: { input: code, output: split.assembly } } }
		},
	}
}

function splitApplication(code: string, id: string) {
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
	const { module, factory, fields } = declaration
	const plugins = fields.get('plugins')?.value
	if (factory.type !== 'ArrowFunctionExpression' || plugins?.type !== 'ArrayExpression')
		return undefined
	const names = new Map<string, AstNode>()
	const whitelistedRefs = new Set<AstNode>()
	const pluginOptionsObjects: AstNode[] = []
	for (const item of plugins.elements as (AstNode | null)[]) {
		if (!item || item.type !== 'CallExpression' || item.optional) return undefined
		const helper = module.imports.get(readIdentifier(item.callee) ?? '')
		if (!helper || !HOST_APP_ENTRIES.has(helper.source) || helper.imported !== 'plugin')
			return undefined
		const args = item.arguments as AstNode[]
		const arg = args[0]
		if (!arg) return undefined
		const selector = unwrapExpression(arg)
		const name = readIdentifier(selector)
		if (!name || names.has(name) || !module.imports.has(name)) return undefined
		names.set(name, selector)
		whitelistedRefs.add(selector)
		if (args[1]) {
			const optionsObject = unwrapExpression(args[1])
			if (optionsObject.type === 'ObjectExpression') pluginOptionsObjects.push(optionsObject)
		}
	}
	if (names.size === 0) return undefined
	// Collect pure-identity AST slots strictly inside the factory's direct returned object literal.
	// Any reference outside these slots (or behind getters/closures/variables) remains non-whitelisted
	// and conservatively cancels partial HMR stripping.
	for (const optionsObject of pluginOptionsObjects) {
		collectOverrideAndForkWhitelist(optionsObject, names, whitelistedRefs)
	}
	const policyValue = fields.get('policy')?.value
	if (policyValue) {
		const policyObject = unwrapExpression(policyValue)
		if (policyObject.type === 'ObjectExpression') {
			const providerDefaults = directPlainPropertyValue(policyObject, 'providerDefaults')
			if (providerDefaults) {
				collectTokenProviderArrayWhitelist(providerDefaults, names, whitelistedRefs)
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
				const definitionValue = directPlainPropertyValue(entryObject, 'definition')
				if (definitionValue) {
					collectPureIdentityRef(definitionValue, names, whitelistedRefs)
				}
				collectOverrideAndForkWhitelist(entryObject, names, whitelistedRefs)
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
					collectPureIdentityRef(ownerValue, names, whitelistedRefs)
				}
			}
		}
	}
	const assembly = new MagicString(code)
	const entry = new MagicString(code)
	const detached = new Set(names.keys())
	for (const statement of ast.body) {
		if (statement.type === 'ImportDeclaration') continue
		if (
			statement.type === 'ExportAllDeclaration' ||
			(statement.type === 'ExportNamedDeclaration' && statement.source)
		)
			return undefined
		let unsafe = false
		walkAst(statement, (node) => {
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
			if (names.has(name) && !whitelistedRefs.has(node)) detached.delete(name)
		})
		if (unsafe || detached.size === 0) return undefined
		entry.remove(statement.start, statement.end)
	}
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

function collectOverrideAndForkWhitelist(
	containerObject: AstNode,
	names: ReadonlyMap<string, AstNode>,
	whitelistedRefs: Set<AstNode>,
): void {
	const overrides = directPlainPropertyValue(containerObject, 'dependencyOverrides')
	if (overrides) collectTokenProviderArrayWhitelist(overrides, names, whitelistedRefs)
	const forksValue = directPlainPropertyValue(containerObject, 'forks')
	if (!forksValue) return
	const forksObject = unwrapExpression(forksValue)
	if (forksObject.type !== 'ObjectExpression') return
	for (const rawFork of (forksObject.properties as AstNode[] | undefined) ?? []) {
		if (
			rawFork.type !== 'Property' ||
			rawFork.computed === true ||
			rawFork.kind !== 'init' ||
			rawFork.method === true
		)
			continue
		const forkBody = rawFork.value ? unwrapExpression(rawFork.value as AstNode) : undefined
		if (forkBody?.type !== 'ObjectExpression') continue
		const forkOverrides = directPlainPropertyValue(forkBody, 'dependencyOverrides')
		if (forkOverrides) collectTokenProviderArrayWhitelist(forkOverrides, names, whitelistedRefs)
	}
}

function collectTokenProviderArrayWhitelist(
	arrayValue: AstNode,
	names: ReadonlyMap<string, AstNode>,
	whitelistedRefs: Set<AstNode>,
): void {
	const array = unwrapExpression(arrayValue)
	if (array.type !== 'ArrayExpression') return
	for (const rawItem of (array.elements as (AstNode | null)[] | undefined) ?? []) {
		if (!rawItem || rawItem.type === 'SpreadElement') continue
		const itemObject = unwrapExpression(rawItem)
		if (itemObject.type !== 'ObjectExpression') continue
		const tokenValue = directPlainPropertyValue(itemObject, 'token')
		if (tokenValue) collectPureIdentityRef(tokenValue, names, whitelistedRefs)
		const providerValue = directPlainPropertyValue(itemObject, 'provider')
		if (providerValue) collectPureIdentityRef(providerValue, names, whitelistedRefs)
	}
}

function collectPureIdentityRef(
	expression: AstNode,
	names: ReadonlyMap<string, AstNode>,
	whitelistedRefs: Set<AstNode>,
): void {
	const node = unwrapExpression(expression)
	if (node.type === 'Identifier') {
		const name = readIdentifier(node)
		if (name && names.has(name)) whitelistedRefs.add(node)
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
		collectPureIdentityBaseOrFork(receiver, names, whitelistedRefs)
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
	whitelistedRefs: Set<AstNode>,
): void {
	if (receiver.type === 'Identifier') {
		const name = readIdentifier(receiver)
		if (name && names.has(name)) whitelistedRefs.add(receiver)
		return
	}
	if (receiver.type !== 'CallExpression' || receiver.optional === true) return
	const callee = unwrapExpression(receiver.callee as AstNode)
	if (callee.type !== 'MemberExpression' || callee.computed === true || callee.optional === true)
		return
	const method = readIdentifier(callee.property)
	const args = (receiver.arguments as AstNode[] | undefined) ?? []
	if (method === 'fork' && args.length === 1 && args[0]?.type !== 'SpreadElement') {
		const target = unwrapExpression(callee.object as AstNode)
		const name = readIdentifier(target)
		if (name && names.has(name)) whitelistedRefs.add(target)
	}
}
