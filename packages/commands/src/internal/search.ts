import { schemaReferences } from '../schema-references'

const BM25_K1 = 1.2
const BM25_SCALE = 30
const SINGULAR_DISCOUNT = 0.85

const PATH_WEIGHT = 4
const META_WEIGHT = 2
const DESC_WEIGHT = 1
const DESC_B = 0.6
const PARAM_WEIGHT = 0.5
const PARAM_B = 0.4

const QUERY_STOP_WORDS: ReadonlySet<string> = new Set([
	'a',
	'an',
	'the',
	'is',
	'are',
	'was',
	'were',
	'be',
	'been',
	'being',
	'to',
	'of',
	'in',
	'on',
	'at',
	'by',
	'for',
	'with',
	'from',
	'into',
	'as',
	'or',
	'and',
	'if',
	'it',
	'its',
	'this',
	'that',
	'these',
	'those',
	'can',
	'how',
	'what',
	'which',
	'who',
	'when',
	'where',
	'why',
	'do',
	'does',
	'has',
	'have',
])

export interface Token {
	readonly text: string
	readonly kind: 'word' | 'cjk-bigram' | 'cjk-unigram'
}

export interface FieldTokens {
	readonly exact: ReadonlySet<string>
	/** Canonical singular forms of plural tokens in this field not already present in `exact`. */
	readonly singularOnly?: ReadonlySet<string>
	readonly length: number
}

export interface TokenizedDoc {
	readonly lowerPath: string
	readonly lastSegment: string
	readonly pathField: FieldTokens
	readonly metaField: FieldTokens
	readonly descField: FieldTokens
	readonly paramField: FieldTokens
	readonly exactPhrases?: ReadonlySet<string>
	readonly cjkUnigrams?: ReadonlySet<string>
	/** Unique primary canonical keys (words + CJK bigrams) for document frequency. */
	readonly primaryKeys: readonly string[]
	/** Unique posting keys (primary canonical keys + CJK unigrams). */
	readonly postingKeys: readonly string[]
}

export interface SearchDocumentSource {
	readonly key: object
	readonly lowerPath: string
	readonly lastSegment: string
	readonly pathSegments: readonly string[]
	readonly title?: string
	readonly keywords?: readonly string[]
	readonly description: string
	readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface SearchIndexEntry<T> {
	readonly item: T
	readonly doc: TokenizedDoc
}

export interface SearchIndex<T> {
	readonly entries: readonly SearchIndexEntry<T>[]
	readonly postings: ReadonlyMap<string, readonly SearchIndexEntry<T>[]>
	readonly byLowerPath: ReadonlyMap<string, readonly SearchIndexEntry<T>[]>
	readonly byLastSegment: ReadonlyMap<string, readonly SearchIndexEntry<T>[]>
	readonly avgDescLen: number
	readonly avgParamLen: number
	readonly size: number
}

export interface SearchIndexOptions<T> {
	readonly query: string
	/** Maximum number of ranked items to return (callers pass `limit + 1` to compute `hasMore`). */
	readonly limit: number
	readonly compareOrder: (left: T, right: T) => number
	readonly filter?: (item: T) => boolean
	readonly scopedEntries?: Iterable<SearchIndexEntry<T>>
}

const tokenizedDocs = new WeakMap<object, TokenizedDoc>()

export function normalizePhrase(value: string): string {
	return value.trim().replaceAll(/\s+/gu, ' ').toLowerCase()
}

/**
 * Conservative English noun singularization only. Deliberately avoids `-ed`/`-ing`/`-ation`
 * stemming so pipeline verbs like `review`/`reviewed` and `install`/`installation` stay distinct.
 */
export function singularizeNoun(token: string): string | undefined {
	if (token.length <= 3 || !/^[a-z]+$/.test(token)) return undefined
	if (token.length > 4 && token.endsWith('ies')) {
		return token.slice(0, -3) + 'y'
	}
	if (/(?:ss|ch|sh|x|z)es$/.test(token)) {
		return token.slice(0, -2)
	}
	if (token.endsWith('s') && !/(?:ss|us|is|os|as)$/.test(token)) {
		return token.slice(0, -1)
	}
	return undefined
}

/**
 * Tokenize Unicode words (including ASCII camelCase/delimiters, Latin diacritics, Kana, Hangul)
 * and CJK Han runs (adjacent bigrams + unigram fallback).
 */
export function tokenize(input: string): Token[] {
	const seen = new Map<string, Token['kind']>()
	const add = (text: string, kind: Token['kind']) => {
		if (!text) return
		const existing = seen.get(text)
		// Prefer stronger token kinds when the same token appears twice.
		if (!existing || (existing === 'cjk-unigram' && kind !== 'cjk-unigram')) {
			seen.set(text, kind)
		}
	}

	const runs = input.match(/[\p{L}\p{N}]+/gu)
	if (runs) {
		for (const run of runs) {
			const segments = run.match(
				/\p{Script=Han}+|\p{Script=Katakana}+|\p{Script=Hiragana}+|[^\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]+/gu,
			)
			if (!segments) continue
			for (const segment of segments) {
				if (/^\p{Script=Han}/u.test(segment)) {
					const chars = Array.from(segment)
					for (let i = 0; i < chars.length; i++) {
						add(chars[i]!, 'cjk-unigram')
						if (i + 1 < chars.length) {
							add(chars[i]! + chars[i + 1]!, 'cjk-bigram')
						}
					}
				} else {
					add(segment.toLowerCase(), 'word')
					const camelParts = segment
						.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
						.replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
						.split(' ')
					if (camelParts.length > 1) {
						for (const part of camelParts) add(part.toLowerCase(), 'word')
					}
				}
			}
		}
	} else {
		// Keep a symbol-only label searchable without scanning the entire catalog.
		add(normalizePhrase(input), 'word')
	}

	return [...seen.entries()].map(([text, kind]) => ({ text, kind }))
}

function extractInputPropertyKeys(
	inputSchema: Readonly<Record<string, unknown>>,
): readonly string[] {
	let target: Record<string, unknown> | undefined = inputSchema
	if (typeof target.$ref === 'string') {
		try {
			target = schemaReferences(inputSchema).chain(inputSchema).at(-1)
		} catch {
			return []
		}
	}
	const props = target?.properties
	if (!props || typeof props !== 'object' || Array.isArray(props)) return []
	return Object.keys(props)
}

function buildFieldTokens(
	inputs: readonly string[],
	primaryKeys: Set<string>,
	cjkUnigrams: Set<string>,
): FieldTokens {
	const exact = new Set<string>()
	let unigramCount = 0
	for (const input of inputs) {
		for (const token of tokenize(input)) {
			if (token.kind === 'cjk-unigram') {
				if (!cjkUnigrams.has(token.text)) {
					cjkUnigrams.add(token.text)
				}
				unigramCount++
			} else {
				exact.add(token.text)
			}
		}
	}
	let singularOnly: Set<string> | undefined
	for (const token of exact) {
		const singular = singularizeNoun(token)
		if (singular !== undefined) {
			primaryKeys.add(singular)
			if (!exact.has(singular)) {
				singularOnly ??= new Set()
				singularOnly.add(singular)
			}
		} else {
			primaryKeys.add(token)
		}
	}
	return {
		exact,
		...(singularOnly !== undefined ? { singularOnly } : {}),
		length: exact.size > 0 ? exact.size : unigramCount,
	}
}

function tokenizeDocument(source: SearchDocumentSource): TokenizedDoc {
	const primaryKeySet = new Set<string>()
	const cjkUnigramSet = new Set<string>()

	const pathField = buildFieldTokens(source.pathSegments, primaryKeySet, cjkUnigramSet)

	const metaInputs: string[] = []
	let exactPhrases: Set<string> | undefined
	if (source.title !== undefined) {
		metaInputs.push(source.title)
		const phrase = normalizePhrase(source.title)
		if (phrase) {
			exactPhrases ??= new Set()
			exactPhrases.add(phrase)
		}
	}
	if (source.keywords !== undefined) {
		for (const keyword of source.keywords) {
			metaInputs.push(keyword)
			const phrase = normalizePhrase(keyword)
			if (phrase) {
				exactPhrases ??= new Set()
				exactPhrases.add(phrase)
			}
		}
	}
	const metaField = buildFieldTokens(metaInputs, primaryKeySet, cjkUnigramSet)
	const descField = buildFieldTokens([source.description], primaryKeySet, cjkUnigramSet)
	const paramField = buildFieldTokens(
		extractInputPropertyKeys(source.inputSchema),
		primaryKeySet,
		cjkUnigramSet,
	)

	const primaryKeys = [...primaryKeySet]
	const postingKeys = cjkUnigramSet.size > 0 ? [...primaryKeys, ...cjkUnigramSet] : primaryKeys

	return Object.freeze({
		lowerPath: source.lowerPath,
		lastSegment: source.lastSegment,
		pathField,
		metaField,
		descField,
		paramField,
		...(exactPhrases !== undefined ? { exactPhrases } : {}),
		...(cjkUnigramSet.size > 0 ? { cjkUnigrams: cjkUnigramSet } : {}),
		primaryKeys,
		postingKeys,
	})
}

/** Return the cached tokenized document for a frozen descriptor/member, tokenizing at most once. */
export function getTokenizedDoc(source: SearchDocumentSource): TokenizedDoc {
	const cached = tokenizedDocs.get(source.key)
	if (cached !== undefined) return cached
	const doc = tokenizeDocument(source)
	if (Object.isFrozen(source.key)) tokenizedDocs.set(source.key, doc)
	return doc
}

/** Build an immutable 4-field BM25F search index over a snapshot of commands. */
export function buildSearchIndex<T>(
	items: readonly T[],
	toSource: (item: T) => SearchDocumentSource,
): SearchIndex<T> {
	const entries: SearchIndexEntry<T>[] = []
	const postings = new Map<string, SearchIndexEntry<T>[]>()
	const byLowerPath = new Map<string, SearchIndexEntry<T>[]>()
	const byLastSegment = new Map<string, SearchIndexEntry<T>[]>()

	let totalDescLen = 0
	let totalParamLen = 0

	for (const item of items) {
		const doc = getTokenizedDoc(toSource(item))
		const entry: SearchIndexEntry<T> = { item, doc }
		entries.push(entry)
		totalDescLen += doc.descField.length
		totalParamLen += doc.paramField.length

		let pathBucket = byLowerPath.get(doc.lowerPath)
		if (!pathBucket) byLowerPath.set(doc.lowerPath, (pathBucket = []))
		pathBucket.push(entry)

		let lastBucket = byLastSegment.get(doc.lastSegment)
		if (!lastBucket) byLastSegment.set(doc.lastSegment, (lastBucket = []))
		lastBucket.push(entry)

		for (const key of doc.postingKeys) {
			let posting = postings.get(key)
			if (!posting) postings.set(key, (posting = []))
			posting.push(entry)
		}
	}

	const size = entries.length
	return Object.freeze({
		entries,
		postings,
		byLowerPath,
		byLastSegment,
		avgDescLen: size > 0 ? totalDescLen / size : 0,
		avgParamLen: size > 0 ? totalParamLen / size : 0,
		size,
	})
}

function fieldMatchWeight(field: FieldTokens, exactQuery: string, stemKey: string): number {
	if (field.exact.has(exactQuery)) return 1
	if (stemKey !== exactQuery) {
		if (field.exact.has(stemKey) || field.singularOnly?.has(stemKey)) return SINGULAR_DISCOUNT
	} else if (field.singularOnly?.has(exactQuery)) {
		return SINGULAR_DISCOUNT
	}
	return 0
}

interface CompiledQueryToken {
	readonly text: string
	readonly stemKey: string
	readonly kind: 'word' | 'cjk-bigram'
	readonly idf: number
}

interface Match<T> {
	readonly item: T
	readonly uniqueExactId: boolean
	readonly contentHits: number
	readonly exact: number
	readonly score: number
	readonly fallbackHits: number
}

function compareMatches<T>(
	a: Match<T>,
	b: Match<T>,
	compareOrder: (left: T, right: T) => number,
): number {
	return (
		(b.uniqueExactId ? 1 : 0) - (a.uniqueExactId ? 1 : 0) ||
		b.contentHits - a.contentHits ||
		b.exact - a.exact ||
		b.score - a.score ||
		b.fallbackHits - a.fallbackHits ||
		compareOrder(a.item, b.item)
	)
}

export interface RankedSearchResult<T> {
	readonly items: T[]
	readonly unambiguousTop: boolean
}

/** Rank matching entries from a SearchIndex using 4-field BM25F and bounded path-substring fallback. */
export function rankSearchIndex<T>(
	index: SearchIndex<T>,
	options: SearchIndexOptions<T>,
): RankedSearchResult<T> {
	const { query, limit, compareOrder, filter, scopedEntries } = options
	if (index.size === 0 || !query || limit <= 0) return { items: [], unambiguousTop: false }

	const lowerQuery = normalizePhrase(query)
	if (!lowerQuery) return { items: [], unambiguousTop: false }

	const rawTokens = tokenize(query)
	const allPrimary = rawTokens.filter(
		(token): token is Token & { readonly kind: 'word' | 'cjk-bigram' } =>
			token.kind !== 'cjk-unigram',
	)
	const fallbackTokens = rawTokens.filter((token) => token.kind === 'cjk-unigram')

	const hasNonStop =
		fallbackTokens.length > 0 ||
		allPrimary.some((token) => token.kind !== 'word' || !QUERY_STOP_WORDS.has(token.text))
	const primaryTokens = hasNonStop
		? allPrimary.filter((token) => token.kind !== 'word' || !QUERY_STOP_WORDS.has(token.text))
		: allPrimary

	const compiledPrimary: CompiledQueryToken[] = primaryTokens.map((token) => {
		const stemKey = token.kind === 'word' ? (singularizeNoun(token.text) ?? token.text) : token.text
		const df = index.postings.get(stemKey)?.length ?? 0
		const idf = df > 0 ? Math.log(1 + (index.size - df + 0.5) / (df + 0.5)) : 0
		return { text: token.text, stemKey, kind: token.kind, idf }
	})

	const allowedCache = filter ? new Map<SearchIndexEntry<T>, boolean>() : undefined
	const isAllowed = (entry: SearchIndexEntry<T>): boolean => {
		if (!filter) return true
		const cached = allowedCache!.get(entry)
		if (cached !== undefined) return cached
		const pass = Boolean(filter(entry.item))
		allowedCache!.set(entry, pass)
		return pass
	}

	let candidates: Iterable<SearchIndexEntry<T>>
	let fullPathHits = 0
	let lastSegmentHits = 0

	if (scopedEntries !== undefined) {
		const scoped: SearchIndexEntry<T>[] = []
		for (const entry of scopedEntries) {
			if (!isAllowed(entry)) continue
			scoped.push(entry)
			if (entry.doc.lowerPath === lowerQuery) fullPathHits++
			if (entry.doc.lastSegment === lowerQuery) lastSegmentHits++
		}
		candidates = scoped
	} else {
		const exactPaths = index.byLowerPath.get(lowerQuery)
		const exactSegments = index.byLastSegment.get(lowerQuery)
		const matched = new Set<SearchIndexEntry<T>>()
		let scanAll = false

		if (exactPaths) {
			for (const entry of exactPaths) {
				if (isAllowed(entry)) {
					fullPathHits++
					matched.add(entry)
				}
			}
		}
		if (exactSegments) {
			for (const entry of exactSegments) {
				if (isAllowed(entry)) {
					lastSegmentHits++
					matched.add(entry)
				}
			}
		}

		for (const qt of compiledPrimary) {
			const posting = index.postings.get(qt.stemKey)
			if (!posting) continue
			if (!filter && posting.length === index.size) {
				scanAll = true
				break
			}
			for (const entry of posting) {
				if (isAllowed(entry)) matched.add(entry)
			}
		}

		if (!scanAll) {
			for (const ft of fallbackTokens) {
				const posting = index.postings.get(ft.text)
				if (!posting) continue
				if (!filter && posting.length === index.size) {
					scanAll = true
					break
				}
				for (const entry of posting) {
					if (isAllowed(entry)) matched.add(entry)
				}
			}
		}

		// Bounded path-substring fallback: only scan when the query has path delimiters (., _, -)
		// or token postings returned fewer than `limit` visible candidates.
		if (
			!scanAll &&
			/^[a-z0-9_.-]+$/.test(lowerQuery) &&
			(/[._-]/.test(lowerQuery) || matched.size < limit)
		) {
			for (const entry of index.entries) {
				if (!matched.has(entry) && entry.doc.lowerPath.includes(lowerQuery) && isAllowed(entry)) {
					matched.add(entry)
				}
			}
		}

		candidates = scanAll ? index.entries : matched
	}

	const { avgDescLen, avgParamLen } = index
	const coveredHanChars = new Set<string>()
	const best: Match<T>[] = []
	let cutoff: Match<T> | undefined

	for (const entry of candidates) {
		const { doc } = entry
		let contentHits = 0
		let fallbackHits = 0
		let bm25f = 0
		let score = 0
		if (coveredHanChars.size > 0) coveredHanChars.clear()

		let exact = 0
		let uniqueExactId = false
		if (doc.lowerPath === lowerQuery) {
			exact = 3
			uniqueExactId = fullPathHits === 1
		} else if (doc.lastSegment === lowerQuery) {
			exact = 2
			uniqueExactId = fullPathHits === 0 && lastSegmentHits === 1
		} else if (doc.exactPhrases?.has(lowerQuery)) {
			exact = 1
		} else if (doc.lowerPath.startsWith(lowerQuery)) {
			score += 250
		} else if (doc.lowerPath.includes(lowerQuery)) {
			score += 120
		}

		for (const qt of compiledPrimary) {
			if (qt.idf === 0) continue
			let combined = 0
			const pathTf = fieldMatchWeight(doc.pathField, qt.text, qt.stemKey)
			if (pathTf > 0) combined += PATH_WEIGHT * pathTf

			const metaTf = fieldMatchWeight(doc.metaField, qt.text, qt.stemKey)
			if (metaTf > 0) combined += META_WEIGHT * metaTf

			if (avgDescLen > 0) {
				const descTf = fieldMatchWeight(doc.descField, qt.text, qt.stemKey)
				if (descTf > 0) {
					combined +=
						(DESC_WEIGHT * descTf) / (1 - DESC_B + DESC_B * (doc.descField.length / avgDescLen))
				}
			}

			if (avgParamLen > 0) {
				const paramTf = fieldMatchWeight(doc.paramField, qt.text, qt.stemKey)
				if (paramTf > 0) {
					combined +=
						(PARAM_WEIGHT * paramTf) /
						(1 - PARAM_B + PARAM_B * (doc.paramField.length / avgParamLen))
				}
			}

			if (combined > 0) {
				bm25f += qt.idf * (((BM25_K1 + 1) * combined) / (BM25_K1 + combined))
				contentHits++
				if (qt.kind === 'cjk-bigram') {
					for (const ch of qt.text) coveredHanChars.add(ch)
				}
			}
		}

		score += BM25_SCALE * bm25f

		if (fallbackTokens.length > 0 && doc.cjkUnigrams) {
			for (const ft of fallbackTokens) {
				if (!coveredHanChars.has(ft.text) && doc.cjkUnigrams.has(ft.text)) {
					fallbackHits++
				}
			}
		}

		if (score === 0 && exact === 0 && fallbackHits === 0) continue
		const hit: Match<T> = {
			item: entry.item,
			uniqueExactId,
			contentHits,
			exact,
			score,
			fallbackHits,
		}
		if (cutoff && compareMatches(hit, cutoff, compareOrder) >= 0) continue
		best.push(hit)
		if (best.length === 2 * limit) {
			best.sort((a, b) => compareMatches(a, b, compareOrder))
			best.length = limit
			cutoff = best[limit - 1]
		}
	}

	const ordered = best
		.sort((a, b) => compareMatches(a, b, compareOrder))
		.slice(0, Math.max(limit, 2))
	const top = ordered[0]
	const second = ordered[1]
	const unambiguousTop =
		top !== undefined &&
		(second === undefined || top.uniqueExactId || top.contentHits > second.contentHits)
	return {
		items: ordered.slice(0, limit).map((hit) => hit.item),
		unambiguousTop,
	}
}

export function searchIndex<T>(index: SearchIndex<T>, options: SearchIndexOptions<T>): T[] {
	return rankSearchIndex(index, options).items
}
