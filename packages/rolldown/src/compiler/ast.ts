import { parseSync, type ParseResult, type Program } from 'oxc-parser'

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

// Source passes share read-only parses. Keep two revisions per module and
// check the exact source text without storing it inside the map key.
const PARSED_PROGRAM_CACHE_LIMIT = 2048
const PARSED_REVISIONS_PER_MODULE = 2
const MAX_CACHED_SOURCE_CHARS = 32 * 1024 * 1024
const MAX_CACHED_FILE_CHARS = 512 * 1024
type SourceParse =
	| { program: Program; error?: undefined }
	| { program?: undefined; error: { message: string; start: number; end: number } }
type CachedRevision = { code: string; result: ParseResult }

const parsedSources = new Map<string, CachedRevision[]>()
let cachedSourceChars = 0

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

/** Import scans may reuse source parses, but never populate the cache with dependencies. */
export function parseModule(
	code: string,
	id: string,
	cache: 'read-only' | 'read-write' | 'off' = 'read-only',
): ParseResult {
	// The filename determines both language and source type.
	const key = cache === 'off' || code.length > MAX_CACHED_FILE_CHARS ? undefined : id
	if (key !== undefined) {
		const revisions = parsedSources.get(key)
		if (revisions) {
			const hitIndex = revisions.findIndex((entry) => entry.code === code)
			if (hitIndex !== -1) {
				const hit = revisions[hitIndex]!
				if (hitIndex > 0) {
					revisions.splice(hitIndex, 1)
					revisions.unshift(hit)
				}
				parsedSources.delete(key)
				parsedSources.set(key, revisions)
				return hit.result
			}
		}
	}

	// OXC only materializes the AST when a consumer requests program.
	const result = parseSync(id, code, {
		lang: getLangFromId(id),
		sourceType: /\.c[jt]s$/.test(id) ? 'commonjs' : 'module',
	})
	if (cache === 'read-write' && key !== undefined) {
		const existing = parsedSources.get(key) ?? []
		parsedSources.delete(key)
		existing.unshift({ code, result })
		cachedSourceChars += code.length
		while (existing.length > PARSED_REVISIONS_PER_MODULE) {
			const dropped = existing.pop()!
			cachedSourceChars -= dropped.code.length
		}
		parsedSources.set(key, existing)
		while (
			parsedSources.size > PARSED_PROGRAM_CACHE_LIMIT ||
			(cachedSourceChars > MAX_CACHED_SOURCE_CHARS && parsedSources.size > 1)
		) {
			const oldestKey = parsedSources.keys().next().value!
			const oldestRevisions = parsedSources.get(oldestKey)!
			parsedSources.delete(oldestKey)
			for (const entry of oldestRevisions) cachedSourceChars -= entry.code.length
		}
	}
	return result
}

export function parseSource(
	code: string,
	id: string,
	options: { cache?: boolean } = {},
): SourceParse {
	const parsed = parseModule(code, id, options.cache === false ? 'off' : 'read-write')
	const problem = parsed.errors[0]
	if (!problem) return { program: parsed.program }
	return {
		error: {
			message: problem.message,
			start: problem.labels[0]?.start ?? 0,
			end: problem.labels[0]?.end ?? 0,
		},
	}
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

/** Literals and templates with no expression have a statically known string value. */
export function readStaticString(node: unknown): string | undefined {
	if (!isNodeLike(node)) return undefined
	if (node.type !== 'TemplateLiteral') return readLiteralString(node)
	if (
		!Array.isArray(node.expressions) ||
		node.expressions.length > 0 ||
		!Array.isArray(node.quasis) ||
		node.quasis.length !== 1
	)
		return undefined
	const quasi = node.quasis[0] as { value?: { cooked?: unknown } }
	const cooked = quasi.value?.cooked
	return typeof cooked === 'string' ? cooked : undefined
}

export function getStaticPropertyName(node: unknown, computed = false): string | null {
	if (computed) return readStaticString(node) ?? null
	return readIdentifier(node) ?? readLiteralString(node) ?? null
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
	const keys = visitorKeys[node.type]
	if (keys && keys.length > 0) {
		ancestors.push(node)
		for (const key of keys) {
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
	}
	leave?.(node)
}

/** Lightweight visitorKeys traversal when callers do not need ancestor stacks or leave hooks. */
export function visitAstNodes(
	node: EstreeNode,
	visitorKeys: VisitorKeys,
	enter: (node: EstreeNode) => void,
): void {
	enter(node)
	const keys = visitorKeys[node.type]
	if (!keys || keys.length === 0) return
	for (let i = 0; i < keys.length; i++) {
		const value = node[keys[i]!]
		if (Array.isArray(value)) {
			for (let j = 0; j < value.length; j++) {
				const child = value[j]
				if (isNodeLike(child)) visitAstNodes(child, visitorKeys, enter)
			}
		} else if (isNodeLike(value)) {
			visitAstNodes(value, visitorKeys, enter)
		}
	}
}
