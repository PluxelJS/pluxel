import {
	getNodeArrayField,
	getNodeField,
	getStaticPropertyName,
	parseStandaloneWithLang,
	type EstreeNode,
} from '../compiler/ast.ts'

const NODE_ARTIFACT_KEY_PATTERN = /\bnode-[0-9a-f]{16}\b/g
const PURE_ANNOTATION_PATTERN = /[@#]__PURE__/

export function extractNodeArtifactKeys(code: string): string[] {
	return [...code.matchAll(NODE_ARTIFACT_KEY_PATTERN)].map((match) => match[0])
}

/**
 * Extract the Node artifact keys that actually survived tree-shaking in one rendered module.
 *
 * Rolldown's `chunk.modules[id].code` keeps a dead top-level `const x = /* @__PURE__ * / fn({ moduleUrl: import.meta.url, ... }, "node-...")`
 * declaration verbatim when `import.meta.url` inside the object literal causes statement-level DCE to retain a bare `import.meta.url;`
 * in `chunk.code`. Filter keys against `chunkKeys` first, then prune any unreferenced, unexported `@__PURE__` declarator in `rendered.code`.
 */
export function renderedModuleNodeArtifactKeys(options: {
	chunkKeys: ReadonlySet<string>
	renderedCode: string
	renderedExports: readonly string[]
	originalCode?: string | null
}): string[] {
	const { chunkKeys, renderedCode, renderedExports, originalCode } = options
	if (!renderedCode || chunkKeys.size === 0) return []
	const candidates = extractNodeArtifactKeys(renderedCode).filter((key) => chunkKeys.has(key))
	if (candidates.length === 0) return []
	if (!PURE_ANNOTATION_PATTERN.test(renderedCode)) return candidates

	const ast = parseStandaloneWithLang(renderedCode, 'rendered.mjs') as unknown as EstreeNode | null
	if (!ast) return candidates

	const exportedByLocal = collectExportedNamesByLocal(originalCode)
	const liveExports = new Set(renderedExports)
	const statements = getNodeArrayField(ast, 'body')
	const live: string[] = []

	for (let index = 0; index < statements.length; index++) {
		const statement = statements[index]!
		const stmtSlice = sliceNode(renderedCode, statement)
		if (!stmtSlice) continue
		const stmtKeys = extractNodeArtifactKeys(stmtSlice).filter((key) => chunkKeys.has(key))
		if (stmtKeys.length === 0) continue
		if (!PURE_ANNOTATION_PATTERN.test(stmtSlice) || statement.type !== 'VariableDeclaration') {
			live.push(...stmtKeys)
			continue
		}
		const declarations = getNodeArrayField(statement, 'declarations')
		for (const declarator of declarations) {
			const declSlice = sliceNode(renderedCode, declarator)
			if (!declSlice) continue
			const declKeys = extractNodeArtifactKeys(declSlice).filter((key) => chunkKeys.has(key))
			if (declKeys.length === 0) continue

			const id = getNodeField(declarator, 'id')
			const init = getNodeField(declarator, 'init')
			const localName = id?.type === 'Identifier' && typeof id.name === 'string' ? id.name : null
			const idEnd = typeof id?.end === 'number' ? id.end : -1
			const initStart = typeof init?.start === 'number' ? init.start : -1
			const prefix =
				idEnd >= 0 && initStart >= idEnd ? renderedCode.slice(idEnd, initStart) : declSlice
			const isPureCall = init?.type === 'CallExpression' && PURE_ANNOTATION_PATTERN.test(prefix)
			if (!localName || !isPureCall) {
				live.push(...declKeys)
				continue
			}

			const exportedNames = exportedByLocal?.get(localName)
			const isExportedAndRendered = exportedNames
				? [...exportedNames].some((name) => liveExports.has(name))
				: liveExports.has(localName)
			if (isExportedAndRendered) {
				live.push(...declKeys)
				continue
			}

			const referencedElsewhere = statements.some((other, otherIndex) => {
				if (otherIndex === index) {
					return declarations.some(
						(otherDecl) => otherDecl !== declarator && referencesIdentifier(otherDecl, localName),
					)
				}
				return referencesIdentifier(other, localName)
			})
			if (referencedElsewhere) {
				live.push(...declKeys)
			}
		}
	}
	return live
}

function collectExportedNamesByLocal(
	originalCode: string | null | undefined,
): Map<string, Set<string>> | null {
	if (!originalCode) return null
	const ast = parseStandaloneWithLang(originalCode, 'source.ts') as unknown as EstreeNode | null
	if (!ast) return null
	const map = new Map<string, Set<string>>()
	const add = (local: string, exported: string) => {
		let names = map.get(local)
		if (!names) map.set(local, (names = new Set()))
		names.add(exported)
	}
	for (const statement of getNodeArrayField(ast, 'body')) {
		if (statement.type === 'ExportNamedDeclaration') {
			if (statement.source) continue
			const declaration = getNodeField(statement, 'declaration')
			if (declaration?.type === 'VariableDeclaration') {
				for (const declarator of getNodeArrayField(declaration, 'declarations')) {
					const id = getNodeField(declarator, 'id')
					if (id?.type === 'Identifier' && typeof id.name === 'string') {
						add(id.name, id.name)
					}
				}
			} else if (
				(declaration?.type === 'FunctionDeclaration' || declaration?.type === 'ClassDeclaration') &&
				getNodeField(declaration, 'id')?.type === 'Identifier'
			) {
				const name = getNodeField(declaration, 'id')!.name
				if (typeof name === 'string') add(name, name)
			}
			for (const specifier of getNodeArrayField(statement, 'specifiers')) {
				const local = getStaticPropertyName(specifier.local)
				const exported = getStaticPropertyName(specifier.exported)
				if (local && exported) add(local, exported)
			}
		} else if (statement.type === 'ExportDefaultDeclaration') {
			const declaration = getNodeField(statement, 'declaration')
			if (declaration?.type === 'Identifier' && typeof declaration.name === 'string') {
				add(declaration.name, 'default')
			}
		}
	}
	return map
}

function referencesIdentifier(node: EstreeNode | null | undefined, name: string): boolean {
	if (!node) return false
	if (node.type === 'Identifier') return node.name === name
	if (node.type === 'MemberExpression') {
		if (referencesIdentifier(getNodeField(node, 'object'), name)) return true
		return node.computed === true && referencesIdentifier(getNodeField(node, 'property'), name)
	}
	if (node.type === 'Property') {
		if (node.computed === true && referencesIdentifier(getNodeField(node, 'key'), name)) return true
		return referencesIdentifier(getNodeField(node, 'value'), name)
	}
	for (const [key, value] of Object.entries(node)) {
		if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range')
			continue
		if (Array.isArray(value)) {
			for (const item of value) {
				if (
					item &&
					typeof item === 'object' &&
					typeof (item as EstreeNode).type === 'string' &&
					referencesIdentifier(item as EstreeNode, name)
				) {
					return true
				}
			}
		} else if (
			value &&
			typeof value === 'object' &&
			typeof (value as EstreeNode).type === 'string' &&
			referencesIdentifier(value as EstreeNode, name)
		) {
			return true
		}
	}
	return false
}

function sliceNode(code: string, node: EstreeNode): string | null {
	return typeof node.start === 'number' && typeof node.end === 'number'
		? code.slice(node.start, node.end)
		: null
}
