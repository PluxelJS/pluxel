import { basename } from 'node:path'
import MagicString from 'magic-string'
import { visitorKeys } from 'oxc-parser'
import type { Plugin } from 'vite'
import {
	parseStandaloneWithLang,
	readIdentifier,
	visitAstNodes,
	type AstNode,
	type EstreeNode,
} from '../compiler/ast'
import { readApplicationDeclaration, unwrapExpression } from '../compiler/deploy-env/analyze'

const query = '?pluxel-assembly'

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
	for (const item of plugins.elements as (AstNode | null)[]) {
		if (!item || item.type !== 'CallExpression' || item.optional) return undefined
		const helper = module.imports.get(readIdentifier(item.callee) ?? '')
		if (helper?.source !== '@pluxel/host' || helper.imported !== 'plugin') return undefined
		const arg = (item.arguments as AstNode[])[0]
		if (!arg) return undefined
		const selector = unwrapExpression(arg)
		const name = readIdentifier(selector)
		if (!name || names.has(name) || !module.imports.has(name)) return undefined
		names.set(name, selector)
	}
	if (names.size === 0) return undefined
	const assembly = new MagicString(code)
	const entry = new MagicString(code)
	// Keep any additional use in the assembly's static import graph. Even a
	// nodeAddress() can carry constructor evidence into the startup snapshot.
	const detached = new Set(names.keys())
	for (const statement of ast.body) {
		if (statement.type === 'ImportDeclaration') continue
		if (
			statement.type === 'ExportAllDeclaration' ||
			(statement.type === 'ExportNamedDeclaration' && statement.source)
		)
			return undefined
		let unsafe = false
		visitAstNodes(statement as unknown as EstreeNode, visitorKeys, (node) => {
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
			if (names.has(name) && names.get(name) !== node) detached.delete(name)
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
