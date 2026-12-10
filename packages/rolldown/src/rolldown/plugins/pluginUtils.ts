import { parseSync, type Program } from 'oxc-parser'

export type AstNode = {
	type?: unknown
	start?: unknown
	end?: unknown
	[key: string]: unknown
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

// All Pluxel source passes consume read-only ASTs. Include the exact source in the key:
// filesystem analysis and transforms can alternate between revisions of the same module.
// A global entry bound limits retention across both modules and revisions in watch mode.
const PARSED_PROGRAM_CACHE_LIMIT = 256
type SourceParse =
	| { program: Program; error?: undefined }
	| { program?: undefined; error: { message: string; start: number; end: number } }

const parsedSources = new Map<string, SourceParse>()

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
	const key = options.cache === false ? undefined : `${lang}\0${sourceType}\0${id}\0${code}`
	if (key !== undefined) {
		const hit = parsedSources.get(key)
		if (hit) {
			parsedSources.delete(key)
			parsedSources.set(key, hit)
			return hit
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
		parsedSources.set(key, result)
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
