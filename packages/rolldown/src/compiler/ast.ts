import { parseSync, type Program } from 'oxc-parser'

export type AstNode = {
	type?: unknown
	start?: unknown
	end?: unknown
	[key: string]: unknown
}

export type EstreeNode = {
	readonly type: string
	readonly range?: readonly [number, number]
	readonly [key: string]: unknown
}

const AST_METADATA_KEYS = new Set([
	'type',
	'start',
	'end',
	'loc',
	'range',
	'comments',
	'leadingComments',
	'trailingComments',
	'innerComments',
])

export type Lang = 'ts' | 'tsx' | 'js' | 'jsx'

// All Pluxel source passes consume read-only ASTs. Key by (lang, sourceType, id) with a
// tiny 2-revision ring per module so alternating pre/post-transform passes hit in O(1)
// reference equality without copying full source text into Map keys or hashing every parse.
const PARSED_PROGRAM_CACHE_LIMIT = 256
const PARSED_REVISIONS_PER_MODULE = 2
type SourceParse =
	| { program: Program; error?: undefined }
	| { program?: undefined; error: { message: string; start: number; end: number } }
type CachedRevision = { code: string; result: SourceParse }

const parsedSources = new Map<string, CachedRevision[]>()

export function getLangFromId(id: string): Lang {
	if (id.endsWith('.tsx')) return 'tsx'
	if (id.endsWith('.ts') || id.endsWith('.mts') || id.endsWith('.cts')) return 'ts'
	if (id.endsWith('.jsx')) return 'jsx'
	return 'js'
}

export function normalizePatterns(
	value: string | string[] | undefined,
	fallback: string[],
): string[] {
	if (Array.isArray(value)) return value
	if (typeof value === 'string') return [value]
	return fallback
}

export function parseSource(
	code: string,
	id: string,
	options: { cache?: boolean } = {},
): SourceParse {
	const lang = getLangFromId(id)
	const sourceType = /\.c[jt]s$/.test(id) ? 'commonjs' : 'module'
	const key = options.cache === false ? undefined : `${lang}\0${sourceType}\0${id}`
	if (key !== undefined) {
		const revisions = parsedSources.get(key)
		if (revisions) {
			const hit = revisions.find((entry) => entry.code === code)
			if (hit) {
				parsedSources.delete(key)
				parsedSources.set(key, revisions)
				return hit.result
			}
		}
	}

	const parsed = parseSync(id, code, { lang, sourceType })
	const problem = parsed.errors[0]
	const result: SourceParse = problem
		? {
				error: {
					message: problem.message,
					start: problem.labels[0]?.start ?? 0,
					end: problem.labels[0]?.end ?? 0,
				},
			}
		: { program: parsed.program }

	if (key !== undefined) {
		const existing = parsedSources.get(key) ?? []
		parsedSources.delete(key)
		existing.unshift({ code, result })
		if (existing.length > PARSED_REVISIONS_PER_MODULE) existing.length = PARSED_REVISIONS_PER_MODULE
		parsedSources.set(key, existing)
		if (parsedSources.size > PARSED_PROGRAM_CACHE_LIMIT) {
			parsedSources.delete(parsedSources.keys().next().value!)
		}
	}
	return result
}

export function parseStandaloneWithLang(
	code: string,
	id: string,
	options?: { cache?: boolean },
): Program | null {
	return parseSource(code, id, options).program ?? null
}

export function walkAst(value: unknown, visit: (node: AstNode) => void): void {
	if (!value || typeof value !== 'object') return
	if (Array.isArray(value)) {
		for (const item of value) walkAst(item, visit)
		return
	}
	const node = value as AstNode
	if (typeof node.type === 'string') visit(node)
	for (const [key, child] of Object.entries(node)) {
		if (!AST_METADATA_KEYS.has(key) && child && typeof child === 'object') walkAst(child, visit)
	}
}

export function readLiteralString(value: unknown): string | undefined {
	if (!value || typeof value !== 'object') return undefined
	const node = value as { type?: unknown; value?: unknown }
	return node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined
}

export function readIdentifier(value: unknown): string | undefined {
	if (!value || typeof value !== 'object') return undefined
	const node = value as { type?: unknown; name?: unknown }
	return node.type === 'Identifier' && typeof node.name === 'string' ? node.name : undefined
}

export function isNodeLike(value: unknown): value is EstreeNode {
	return (
		Boolean(value) &&
		typeof value === 'object' &&
		typeof (value as { type?: unknown }).type === 'string'
	)
}

export function getNodeField(node: EstreeNode, key: string): EstreeNode | null {
	return isNodeLike(node[key]) ? node[key] : null
}

export function getNodeArrayField(node: EstreeNode, key: string): EstreeNode[] {
	const value = node[key]
	return Array.isArray(value) ? value.filter(isNodeLike) : []
}

export function unwrapExpression(node: unknown): EstreeNode | null {
	let current = isNodeLike(node) ? node : null
	while (current) {
		if (current.type === 'ChainExpression') {
			current = isNodeLike(current.expression) ? current.expression : null
			continue
		}
		if (
			current.type === 'TSAsExpression' ||
			current.type === 'TSSatisfiesExpression' ||
			current.type === 'TSTypeAssertion' ||
			current.type === 'TSNonNullExpression' ||
			current.type === 'ParenthesizedExpression'
		) {
			current = isNodeLike(current.expression) ? current.expression : null
			continue
		}
		break
	}
	return current
}

export function getStaticPropertyName(node: unknown, computed = false): string | null {
	if (!isNodeLike(node)) return null
	if (!computed && node.type === 'Identifier' && typeof node.name === 'string') return node.name
	if (node.type === 'Literal' && typeof node.value === 'string') return node.value
	if (
		computed &&
		node.type === 'TemplateLiteral' &&
		Array.isArray(node.expressions) &&
		node.expressions.length === 0 &&
		Array.isArray(node.quasis) &&
		node.quasis.length === 1
	) {
		const quasi = node.quasis[0] as { value?: { cooked?: unknown } }
		return typeof quasi.value?.cooked === 'string' ? quasi.value.cooked : null
	}
	return null
}

export type VisitorKeys = Readonly<Record<string, readonly string[]>>

/** Walk one parsed tree. Ancestors belong to the traversal and are valid during callbacks. */
export function visitAst(
	node: EstreeNode,
	visitorKeys: VisitorKeys,
	ancestors: EstreeNode[],
	enter: (node: EstreeNode) => void,
	leave?: (node: EstreeNode) => void,
): void {
	enter(node)
	ancestors.push(node)
	for (const key of visitorKeys[node.type] ?? []) {
		const value = node[key]
		if (Array.isArray(value)) {
			for (const child of value) {
				if (isNodeLike(child)) visitAst(child, visitorKeys, ancestors, enter, leave)
			}
		} else if (isNodeLike(value)) {
			visitAst(value, visitorKeys, ancestors, enter, leave)
		}
	}
	ancestors.pop()
	leave?.(node)
}
