import { basename } from 'node:path'
import MagicString from 'magic-string'
import { visitorKeys } from 'oxc-parser'
import type { Plugin } from 'vite'
import {
	parseStandaloneWithLang,
	readIdentifier,
	visitAst,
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
	const factoryBody = factory.body as AstNode
	for (const statement of ast.body) {
		if (statement.type === 'ImportDeclaration') {
			const selected = statement.specifiers.filter((spec) => names.has(spec.local.name))
			if (selected.length > 0) {
				if (
					statement.importKind === 'type' ||
					selected.some((spec) => spec.type !== 'ImportSpecifier')
				)
					return undefined
				if (selected.length === statement.specifiers.length) {
					assembly.remove(statement.start, statement.end)
				} else {
					const remaining = statement.specifiers.filter((spec) => !names.has(spec.local.name))
					const defaultSpec = remaining.find((spec) => spec.type === 'ImportDefaultSpecifier')
					const namedSpecs = remaining.filter((spec) => spec.type === 'ImportSpecifier')
					if (remaining.length !== (defaultSpec ? 1 : 0) + namedSpecs.length) return undefined
					const namedPart =
						namedSpecs.length > 0
							? `{ ${namedSpecs.map((spec) => code.slice(spec.start, spec.end)).join(', ')} }`
							: ''
					const specPart =
						defaultSpec && namedPart
							? `${code.slice(defaultSpec.start, defaultSpec.end)}, ${namedPart}`
							: defaultSpec
								? code.slice(defaultSpec.start, defaultSpec.end)
								: namedPart
					assembly.overwrite(statement.start, statement.source.start, `import ${specPart} from `)
				}
			}
			continue
		}
		if (
			statement.type === 'ExportAllDeclaration' ||
			(statement.type === 'ExportNamedDeclaration' && statement.source)
		)
			return undefined
		// Any other use (including a closure, shadow or re-export) belongs to assembly.
		let unsafe = false
		const ancestors: EstreeNode[] = []
		visitAst(statement as unknown as EstreeNode, visitorKeys, ancestors, (node) => {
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
			if (names.has(name) && names.get(name) !== node) {
				if (!isSafeStaticAddressCall(node, ancestors, factoryBody)) unsafe = true
			}
		})
		if (unsafe) return undefined
		entry.remove(statement.start, statement.end)
	}
	const params = factory.params as AstNode[]
	const body = factory.body as AstNode
	// A strict directive forbids a destructuring parameter, even inside an ES module.
	if (body.type === 'BlockStatement' && (body.body as AstNode[])[0]?.directive === 'use strict')
		return undefined
	const args = [...names.keys()].join(',')
	const original = params.map((param) => code.slice(Number(param.start), Number(param.end)))
	// Bind as a parameter, not an enclosing closure that would pin the initial constructors.
	const prefix = (factory.async ? 'async ' : '') + '([' + args + '],' + original.join(',') + ') => '
	const expression = body.type === 'ObjectExpression'
	assembly.overwrite(Number(factory.start), Number(body.start), prefix + (expression ? '(' : ''))
	if (expression) assembly.appendLeft(Number(body.end), ')')
	const source = JSON.stringify('./' + basename(id) + query)
	entry.append(`
import __pluxelAssembly from ${source}
export * from ${source}
import { bindViteApplication as __pluxelBind } from '@pluxel/host/internal'
export default __pluxelBind(__pluxelAssembly, [${args}])
`)
	const output = (result: MagicString) => ({
		code: result.toString(),
		map: result.generateMap({ hires: true }),
	})
	return { entry: output(entry), assembly: output(assembly) }
}

function isSafeStaticAddressCall(
	node: EstreeNode,
	ancestors: readonly EstreeNode[],
	factoryBody: AstNode,
): boolean {
	if (ancestors.length < 2 || !ancestors.includes(factoryBody as unknown as EstreeNode)) {
		return false
	}
	const member = ancestors[ancestors.length - 1]
	const call = ancestors[ancestors.length - 2]
	if (
		!member ||
		member.type !== 'MemberExpression' ||
		member.object !== node ||
		member.computed === true ||
		member.optional === true
	) {
		return false
	}
	const method = readIdentifier(member.property)
	if (method !== 'address' && method !== 'nodeAddress') return false
	if (
		!call ||
		call.type !== 'CallExpression' ||
		call.callee !== member ||
		call.optional === true ||
		!Array.isArray(call.arguments)
	) {
		return false
	}
	if (method === 'address') return call.arguments.length === 0
	return (
		call.arguments.length <= 1 &&
		call.arguments.every((arg) => (arg as AstNode | null)?.type !== 'SpreadElement')
	)
}
