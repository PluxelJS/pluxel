import { visitorKeys, type EcmaScriptModule, type Program, type ValueSpan } from 'oxc-parser'
import {
	type EstreeNode,
	getNodeField,
	parseModule,
	readIdentifier,
	readStaticString,
	unwrapExpression,
	visitAst,
	visitAstNodes,
} from './ast.ts'
import { indexModule, isModuleBindingVisible } from './plugin-ast.ts'

export type CollectedImportKind = 'static' | 'dynamic'

export interface CollectedImportSpecifier {
	specifier: string
	kind: CollectedImportKind
	typeOnly: boolean
	require?: true
	start?: number
	end?: number
}

/** Use OXC module requests unless the original syntax is needed to classify an edge. */
export function readModuleImports(code: string, id: string, options: { commonjs?: boolean } = {}) {
	const parsed = parseModule(code, id)
	if (parsed.errors.length > 0) return undefined
	const imports = readStaticImports(parsed.module, code) ?? collectImportSpecifiers(parsed.program)
	if (options.commonjs && (/\brequire\b/.test(code) || code.includes('\\u'))) {
		collectRequires(parsed.program, imports)
	}
	return { parsed, imports }
}

// Only a free require() is a CommonJS request. A caller may use the same
// identifier for an import, a local API or a callback parameter.
function collectRequires(program: Program, imports: CollectedImportSpecifier[]) {
	const root = program as unknown as EstreeNode
	const bindings = indexModule(root)
	const imported = bindings.imports.get('require')
	const shadowed = bindings.locals.has('require') || (imported && !imported.typeOnly)
	const ancestors: EstreeNode[] = []
	visitAst(root, visitorKeys, ancestors, (node) => {
		let source: EstreeNode | null
		if (node.type === 'TSImportEqualsDeclaration') {
			const reference = getNodeField(node, 'moduleReference')
			if (node.importKind === 'type' || reference?.type !== 'TSExternalModuleReference') return
			source = getNodeField(reference, 'expression')
		} else {
			if (shadowed || node.type !== 'CallExpression') return
			if (readIdentifier(unwrapExpression(node.callee)) !== 'require') return
			if (!Array.isArray(node.arguments) || !isModuleBindingVisible('require', ancestors)) return
			source = unwrapExpression(node.arguments[0])
		}
		const specifier = readStaticString(source)
		if (specifier)
			imports.push(withRange({ specifier, kind: 'static', require: true, typeOnly: false }, source))
	})
}

/**
 * OXC omits empty re-exports and cannot distinguish empty type imports from side effects.
 * Ambiguous declarations and dynamic expressions need the original AST.
 */
function readStaticImports(
	module: EcmaScriptModule,
	code: string,
): CollectedImportSpecifier[] | undefined {
	if (
		module.dynamicImports.length > 0 ||
		/\b(?:import|export)\s*(?:type\b\s*)?(?:\/|\{\s*[}/])/.test(code)
	)
		return undefined

	// Re-exports may refer back to an earlier import or share a single source clause.
	// Preserve one edge per clause and keep it at runtime if any binding needs it.
	const requests = new Map<number, CollectedImportSpecifier>()
	const record = ({ value, start, end }: ValueSpan, typeOnly: boolean) => {
		if (!value) return
		const previous = requests.get(start)
		if (previous) previous.typeOnly &&= typeOnly
		else requests.set(start, { kind: 'static', specifier: value, start, end, typeOnly })
	}
	for (const { moduleRequest, entries } of module.staticImports)
		record(moduleRequest, entries.length > 0 && entries.every((entry) => entry.isType))
	for (const { entries } of module.staticExports)
		for (const { moduleRequest, isType } of entries)
			if (moduleRequest) record(moduleRequest, isType)
	return [...requests.values()].sort((a, b) => a.start - b.start)
}

export function collectImportSpecifiers(ast: Program): CollectedImportSpecifier[] {
	const out: CollectedImportSpecifier[] = []

	for (const node of ast.body) {
		if (
			node.type !== 'ImportDeclaration' &&
			node.type !== 'ExportNamedDeclaration' &&
			node.type !== 'ExportAllDeclaration'
		)
			continue
		if (!node.source?.value) continue
		const typeOnly =
			node.type === 'ImportDeclaration'
				? node.importKind === 'type' ||
					(node.specifiers.length > 0 &&
						node.specifiers.every(
							(item) => item.type === 'ImportSpecifier' && item.importKind === 'type',
						))
				: node.exportKind === 'type' ||
					(node.type === 'ExportNamedDeclaration' &&
						node.specifiers.length > 0 &&
						node.specifiers.every((item) => item.exportKind === 'type'))
		const { value: specifier, start, end } = node.source
		out.push({ kind: 'static', specifier, start, end, typeOnly })
	}

	visitAstNodes(ast as unknown as EstreeNode, visitorKeys, (node) => {
		if (node.type === 'ImportExpression') {
			const source = unwrapExpression(node.source)
			const specifier = readStaticString(source)
			if (specifier) out.push(withRange({ specifier, kind: 'dynamic', typeOnly: false }, source))
		}
	})

	return out
}

function withRange<T extends CollectedImportSpecifier>(item: T, node: unknown): T {
	if (!node || typeof node !== 'object') return item
	const range = node as { start?: unknown; end?: unknown }
	if (typeof range.start === 'number') item.start = range.start
	if (typeof range.end === 'number') item.end = range.end
	return item
}
