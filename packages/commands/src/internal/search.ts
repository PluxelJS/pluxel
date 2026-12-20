import { CommandConfigError } from '../failures'
import { schemaReferences } from '../schema-references'

const BM25_K1 = 1.2
const BM25_SCALE = 30
const SINGULAR_DISCOUNT = 0.85
const SUBWORD_DISCOUNT = 0.6

const PATH_WEIGHT = 4
const META_WEIGHT = 2
const DESC_WEIGHT = 1
const DESC_B = 0.6
const PARAM_WEIGHT = 0.5
const PARAM_B = 0.4

const SEGMENTER_CACHE_LIMIT = 16
const HAN_CHAR_RE = /\p{Script=Han}/u
const SCRIPTLESS_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u
const SCRIPT_SPLIT_RE =
	/\p{Script=Han}+|\p{Script=Katakana}+|\p{Script=Hiragana}+|\p{Script=Thai}+|[^\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Thai}]+/gu
const WORD_RUN_RE = /[\p{L}\p{N}]+/gu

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

const CJK_STOP_WORDS: ReadonlySet<string> = new Set([
	'的',
	'了',
	'和',
	'与',
	'或',
	'及',
	'在',
	'是',
	'把',
	'将',
	'对',
	'为',
	'个',
	'条',
	'项',
])

/** Pluggable word segmenter (for example `@node-rs/jieba` `cutForSearch` in Node or AOT builds). */
export type CommandTokenizer = (text: string, locale?: string) => Iterable<string>

export interface PrecompiledDocRecord {
	readonly path: readonly number[]
	readonly meta: readonly number[]
	readonly desc: readonly number[]
	readonly param: readonly number[]
	readonly phrases?: readonly string[]
}

export interface PrecompiledCommandSearch {
	readonly schemaVersion: 1
	readonly terms: readonly string[]
	/** Keyed by normalized locale (`'en'`, `'zh-cn'`, ...), then by deterministic `computeSourceFingerprint`. */
	readonly locales: Readonly<Record<string, Readonly<Record<string, PrecompiledDocRecord>>>>
}

export interface CommandSearchCorpusLocaleText {
	readonly title?: string
	readonly description: string
}

export interface CommandSearchCorpusEntry {
	readonly lowerPath: string
	readonly lastSegment: string
	readonly pathSegments: readonly string[]
	readonly keywords?: readonly string[]
	readonly paramKeys: readonly string[]
	/** Localized `{ title?, description }` keyed by normalized locale (`'en'`, `'zh-cn'`, ...). */
	readonly locales: Readonly<Record<string, CommandSearchCorpusLocaleText>>
}

/**
 * Pure JSON, tokenizer-independent command metadata IR emitted by package prebuilds (`vp pack`)
 * or extracted from local source modules and compiled once with the application's tokenizer.
 */
export interface CommandSearchCorpus {
	readonly schemaVersion: 1
	readonly entries: readonly CommandSearchCorpusEntry[]
}

export interface CompileCommandSearchCorpusOptions {
	/**
	 * Locales to compile alongside canonical `'en'` (e.g. `['en', 'zh-CN']`).
	 * When omitted, every locale present across the corpus entries is compiled.
	 */
	readonly locales?: readonly string[]
	/** Build-time word segmenter (e.g. `@node-rs/jieba`). Defaults to `Intl.Segmenter`. */
	readonly tokenizer?: CommandTokenizer
}

export interface SearchBuildConfig {
	readonly locale?: string
	/** Host catalog topology (`'fixed'` closed-world vs `'open'` dynamic/HMR). @defaultValue 'open' */
	readonly catalog?: 'fixed' | 'open'
	readonly precompiled?: PrecompiledCommandSearch
	readonly tokenizer?: CommandTokenizer
}

export interface SearchTopMatch {
	readonly exactId: boolean
	readonly queryTerms: number
	readonly matchedTerms: number
	readonly runnerUpTerms: number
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
	/** Unique canonical posting keys (words + singular stems). */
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
	readonly paramKeys?: readonly string[]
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
	readonly cjkTerms: readonly string[]
	readonly maxCjkTermLen: number
	readonly avgDescLen: number
	readonly avgParamLen: number
	readonly size: number
	readonly locale: string
	readonly tokenizer?: CommandTokenizer
}

export interface SearchIndexOptions<T> {
	readonly query: string
	/** Maximum number of ranked items to return (callers pass `limit + 1` to compute `hasMore`). */
	readonly limit: number
	readonly compareOrder: (left: T, right: T) => number
	readonly filter?: (item: T) => boolean
	readonly scopedEntries?: Iterable<SearchIndexEntry<T>>
}

export interface RankedSearchResult<T> {
	readonly items: T[]
	readonly topMatch?: SearchTopMatch
}

const defaultDocCache = new WeakMap<object, Map<string, TokenizedDoc>>()
const customDocCaches = new WeakMap<CommandTokenizer, WeakMap<object, Map<string, TokenizedDoc>>>()
const segmenterCache = new Map<string, Intl.Segmenter>()

export function normalizePhrase(value: string): string {
	return value.trim().replaceAll(/\s+/gu, ' ').toLowerCase()
}

export function normalizeSearchLocale(locale?: string): string {
	if (locale === undefined) return 'en'
	const cleaned = locale.trim().replaceAll('_', '-').toLowerCase()
	return cleaned || 'en'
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

function getIntlSegmenter(locale: string): Intl.Segmenter | undefined {
	if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return undefined
	let cached = segmenterCache.get(locale)
	if (cached) return cached
	try {
		cached = new Intl.Segmenter(locale, { granularity: 'word' })
	} catch {
		cached = new Intl.Segmenter('en', { granularity: 'word' })
	}
	if (segmenterCache.size >= SEGMENTER_CACHE_LIMIT) {
		const oldest = segmenterCache.keys().next().value
		if (oldest !== undefined) segmenterCache.delete(oldest)
	}
	segmenterCache.set(locale, cached)
	return cached
}

function addIdentifierTokens(segment: string, out: Set<string>): void {
	const lower = segment.toLowerCase()
	if (lower) out.add(lower)
	const camelParts = segment
		.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.split(' ')
	if (camelParts.length > 1) {
		for (const part of camelParts) {
			const lowerPart = part.toLowerCase()
			if (lowerPart) out.add(lowerPart)
		}
	}
}

function collectCleanedScriptWords(rawWords: Iterable<string>, out: Set<string>): void {
	const candidates: string[] = []
	for (const raw of rawWords) {
		const matches = raw.match(WORD_RUN_RE)
		if (!matches) continue
		for (const item of matches) {
			const token = item.toLowerCase()
			if (token) candidates.push(token)
		}
	}
	if (candidates.length === 0) return
	const hasContent = candidates.some((token) => !CJK_STOP_WORDS.has(token))
	for (const token of candidates) {
		if (!hasContent || !CJK_STOP_WORDS.has(token)) {
			out.add(token)
		}
	}
}

function segmentScriptlessText(
	segment: string,
	locale: string,
	tokenizer?: CommandTokenizer,
): string[] {
	const out = new Set<string>()
	if (tokenizer) {
		collectCleanedScriptWords(tokenizer(segment, locale), out)
		return [...out]
	}
	const segmenter = getIntlSegmenter(locale)
	if (segmenter) {
		const words: string[] = []
		for (const part of segmenter.segment(segment)) {
			if (part.isWordLike) words.push(part.segment)
		}
		collectCleanedScriptWords(words, out)
		return [...out]
	}
	// Fallback only for stripped embedded runtimes lacking Intl.Segmenter in un-precompiled mode.
	const chars = Array.from(segment.toLowerCase())
	if (chars.length <= 2) {
		out.add(chars.join(''))
	} else {
		for (let i = 0; i + 1 < chars.length; i++) {
			out.add(chars[i]! + chars[i + 1]!)
		}
	}
	return [...out]
}

/**
 * Segment natural text, identifiers (camelCase + delimiters), and CJK/scriptless words using
 * a custom tokenizer (such as Jieba) or runtime-native `Intl.Segmenter` dictionary segmentation.
 */
export function tokenize(input: string, locale = 'en', tokenizer?: CommandTokenizer): string[] {
	const out = new Set<string>()
	const runs = input.match(WORD_RUN_RE)
	if (runs) {
		for (const run of runs) {
			if (!SCRIPTLESS_RE.test(run)) {
				addIdentifierTokens(run, out)
				continue
			}
			const segments = run.match(SCRIPT_SPLIT_RE)
			if (!segments) continue
			for (const segment of segments) {
				if (SCRIPTLESS_RE.test(segment)) {
					for (const word of segmentScriptlessText(segment, locale, tokenizer)) {
						out.add(word)
					}
				} else {
					addIdentifierTokens(segment, out)
				}
			}
		}
	} else {
		const symbol = normalizePhrase(input)
		if (symbol) out.add(symbol)
	}
	return [...out]
}

export function extractInputPropertyKeys(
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

/** Deterministic, dependency-free 64-bit content fingerprint (2x32-bit FNV-1a lanes) for AOT matching. */
export function computeSourceFingerprint(
	source: SearchDocumentSource,
	paramKeys: readonly string[] = source.paramKeys ?? extractInputPropertyKeys(source.inputSchema),
): string {
	const payload =
		source.lowerPath +
		'\x1e' +
		source.pathSegments.join('\x1f') +
		'\x1e' +
		(source.title ?? '') +
		'\x1e' +
		(source.keywords ? source.keywords.join('\x1f') : '') +
		'\x1e' +
		source.description +
		'\x1e' +
		paramKeys.join('\x1f')

	let h1 = 0x811c9dc5
	let h2 = 0x01000193
	for (let i = 0; i < payload.length; i++) {
		const code = payload.charCodeAt(i)
		h1 ^= code
		h1 = Math.imul(h1, 0x01000193)
		h2 ^= code ^ (i & 0xff)
		h2 = Math.imul(h2, 0x85ebca6b)
	}
	return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

function buildFieldFromExactTokens(
	tokens: Iterable<string>,
	postingKeySet: Set<string>,
): FieldTokens {
	const exact = new Set<string>(tokens)
	let singularOnly: Set<string> | undefined
	for (const token of exact) {
		postingKeySet.add(token)
		const singular = singularizeNoun(token)
		if (singular !== undefined) {
			postingKeySet.add(singular)
			if (!exact.has(singular)) {
				singularOnly ??= new Set()
				singularOnly.add(singular)
			}
		}
	}
	return {
		exact,
		...(singularOnly !== undefined ? { singularOnly } : {}),
		length: exact.size,
	}
}

function buildFieldTokens(
	inputs: readonly string[],
	locale: string,
	tokenizer: CommandTokenizer | undefined,
	postingKeySet: Set<string>,
): FieldTokens {
	const exact = new Set<string>()
	for (const input of inputs) {
		for (const token of tokenize(input, locale, tokenizer)) {
			exact.add(token)
		}
	}
	return buildFieldFromExactTokens(exact, postingKeySet)
}

function collectExactPhrases(source: SearchDocumentSource): Set<string> | undefined {
	let exactPhrases: Set<string> | undefined
	if (source.title !== undefined) {
		const phrase = normalizePhrase(source.title)
		if (phrase) {
			exactPhrases ??= new Set()
			exactPhrases.add(phrase)
		}
	}
	if (source.keywords !== undefined) {
		for (const keyword of source.keywords) {
			const phrase = normalizePhrase(keyword)
			if (phrase) {
				exactPhrases ??= new Set()
				exactPhrases.add(phrase)
			}
		}
	}
	return exactPhrases
}

function tokenizeDocument(
	source: SearchDocumentSource,
	locale: string,
	tokenizer?: CommandTokenizer,
): TokenizedDoc {
	const postingKeySet = new Set<string>()
	const pathField = buildFieldTokens(source.pathSegments, locale, tokenizer, postingKeySet)

	const metaInputs: string[] = []
	if (source.title !== undefined) metaInputs.push(source.title)
	if (source.keywords !== undefined) metaInputs.push(...source.keywords)
	const exactPhrases = collectExactPhrases(source)

	const metaField = buildFieldTokens(metaInputs, locale, tokenizer, postingKeySet)
	const descField = buildFieldTokens([source.description], locale, tokenizer, postingKeySet)
	const paramField = buildFieldTokens(
		source.paramKeys ?? extractInputPropertyKeys(source.inputSchema),
		'en',
		undefined,
		postingKeySet,
	)

	return Object.freeze({
		lowerPath: source.lowerPath,
		lastSegment: source.lastSegment,
		pathField,
		metaField,
		descField,
		paramField,
		...(exactPhrases !== undefined ? { exactPhrases } : {}),
		postingKeys: [...postingKeySet],
	})
}

function hydratePrecompiledDoc(
	source: SearchDocumentSource,
	record: PrecompiledDocRecord,
	terms: readonly string[],
): TokenizedDoc {
	const readTerms = (ids: readonly number[]): string[] => {
		const out: string[] = []
		for (const id of ids) {
			const term = terms[id]
			if (typeof term !== 'string') {
				throw new CommandConfigError({
					message: `Precompiled search term index ${String(id)} is out of bounds`,
					details: { field: 'prebuild' },
				})
			}
			out.push(term)
		}
		return out
	}
	const postingKeySet = new Set<string>()
	const pathField = buildFieldFromExactTokens(readTerms(record.path), postingKeySet)
	const metaField = buildFieldFromExactTokens(readTerms(record.meta), postingKeySet)
	const descField = buildFieldFromExactTokens(readTerms(record.desc), postingKeySet)
	const paramField = buildFieldFromExactTokens(readTerms(record.param), postingKeySet)
	const exactPhrases =
		record.phrases && record.phrases.length > 0 ? new Set(record.phrases) : undefined

	return Object.freeze({
		lowerPath: source.lowerPath,
		lastSegment: source.lastSegment,
		pathField,
		metaField,
		descField,
		paramField,
		...(exactPhrases !== undefined ? { exactPhrases } : {}),
		postingKeys: [...postingKeySet],
	})
}

function resolvePrecompiledBucket(
	precompiled: PrecompiledCommandSearch,
	locale: string,
): Readonly<Record<string, PrecompiledDocRecord>> | undefined {
	const direct = precompiled.locales[locale]
	if (direct) return direct
	const sep = locale.indexOf('-')
	if (sep > 0) {
		const base = locale.slice(0, sep)
		if (precompiled.locales[base]) return precompiled.locales[base]
	}
	return undefined
}

export function validatePrecompiledCommandSearch(
	value: unknown,
	field: string,
): PrecompiledCommandSearch {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new CommandConfigError({
			message: `Expected ${field} to be a PrecompiledCommandSearch object`,
			details: { field },
		})
	}
	const candidate = value as Partial<PrecompiledCommandSearch>
	if (candidate.schemaVersion !== 1) {
		throw new CommandConfigError({
			message: `Unsupported ${field}.schemaVersion ${String(candidate.schemaVersion)} (expected 1)`,
			details: { field },
		})
	}
	if (
		!Array.isArray(candidate.terms) ||
		candidate.terms.some((term) => typeof term !== 'string' || term.length === 0)
	) {
		throw new CommandConfigError({
			message: `Expected ${field}.terms to be an array of non-empty strings`,
			details: { field },
		})
	}
	if (
		!candidate.locales ||
		typeof candidate.locales !== 'object' ||
		Array.isArray(candidate.locales)
	) {
		throw new CommandConfigError({
			message: `Expected ${field}.locales to be a locale record`,
			details: { field },
		})
	}
	const termCount = candidate.terms.length
	for (const [loc, bucket] of Object.entries(candidate.locales)) {
		if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
			throw new CommandConfigError({
				message: `Expected ${field}.locales["${loc}"] to be a document record`,
				details: { field },
			})
		}
		for (const [fp, rec] of Object.entries(bucket)) {
			if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
				throw new CommandConfigError({
					message: `Invalid precompiled document record at ${field}.locales["${loc}"]["${fp}"]`,
					details: { field },
				})
			}
			for (const slot of ['path', 'meta', 'desc', 'param'] as const) {
				const arr = rec[slot]
				if (
					!Array.isArray(arr) ||
					arr.some(
						(id) => typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= termCount,
					)
				) {
					throw new CommandConfigError({
						message: `Invalid term ID array at ${field}.locales["${loc}"]["${fp}"].${slot}`,
						details: { field },
					})
				}
			}
			if (
				rec.phrases !== undefined &&
				(!Array.isArray(rec.phrases) || rec.phrases.some((p) => typeof p !== 'string'))
			) {
				throw new CommandConfigError({
					message: `Invalid phrases array at ${field}.locales["${loc}"]["${fp}"].phrases`,
					details: { field },
				})
			}
		}
	}
	return candidate as PrecompiledCommandSearch
}

/** Build a string-interned, JSON-serializable AOT search corpus across one or more locales. */
export function precompileSearchSources(
	locales: Readonly<Record<string, readonly SearchDocumentSource[]>>,
	tokenizer?: CommandTokenizer,
): PrecompiledCommandSearch {
	const termToId = new Map<string, number>()
	const terms: string[] = []
	const internAll = (tokens: Iterable<string>): number[] => {
		const ids: number[] = []
		for (const token of tokens) {
			let id = termToId.get(token)
			if (id === undefined) {
				id = terms.length
				terms.push(token)
				termToId.set(token, id)
			}
			ids.push(id)
		}
		return ids
	}

	const compiledLocales: Record<string, Record<string, PrecompiledDocRecord>> = {}
	for (const [rawLocale, sources] of Object.entries(locales)) {
		const normLocale = normalizeSearchLocale(rawLocale)
		const bucket = (compiledLocales[normLocale] ??= {})
		for (const source of sources) {
			const paramKeys = source.paramKeys ?? extractInputPropertyKeys(source.inputSchema)
			const fingerprint = computeSourceFingerprint(source, paramKeys)
			if (bucket[fingerprint]) continue
			const doc = tokenizeDocument(source, normLocale, tokenizer)
			const phrases = doc.exactPhrases ? [...doc.exactPhrases] : undefined
			bucket[fingerprint] = Object.freeze({
				path: Object.freeze(internAll(doc.pathField.exact)),
				meta: Object.freeze(internAll(doc.metaField.exact)),
				desc: Object.freeze(internAll(doc.descField.exact)),
				param: Object.freeze(internAll(doc.paramField.exact)),
				...(phrases && phrases.length > 0 ? { phrases: Object.freeze(phrases) } : {}),
			})
		}
		Object.freeze(bucket)
	}

	return Object.freeze({
		schemaVersion: 1,
		terms: Object.freeze(terms),
		locales: Object.freeze(compiledLocales),
	})
}

const EMPTY_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({})

function assertStringArray(value: unknown, label: string): readonly string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
		throw new CommandConfigError({
			message: `Expected ${label} to be an array of strings`,
			details: { field: label },
		})
	}
	return Object.freeze([...value])
}

/** Validate and freeze a portable `CommandSearchCorpus` JSON artifact. */
export function validateCommandSearchCorpus(value: unknown, field: string): CommandSearchCorpus {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new CommandConfigError({
			message: `Expected ${field} to be a CommandSearchCorpus object`,
			details: { field },
		})
	}
	const candidate = value as Partial<CommandSearchCorpus>
	if (candidate.schemaVersion !== 1) {
		throw new CommandConfigError({
			message: `Unsupported ${field}.schemaVersion ${String(candidate.schemaVersion)} (expected 1)`,
			details: { field },
		})
	}
	if (!Array.isArray(candidate.entries)) {
		throw new CommandConfigError({
			message: `Expected ${field}.entries to be an array`,
			details: { field },
		})
	}
	const entries: CommandSearchCorpusEntry[] = []
	for (let i = 0; i < candidate.entries.length; i++) {
		const raw = candidate.entries[i] as Partial<CommandSearchCorpusEntry> | null | undefined
		const itemField = `${field}.entries[${i}]`
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
			throw new CommandConfigError({
				message: `Expected ${itemField} to be an object`,
				details: { field: itemField },
			})
		}
		if (typeof raw.lowerPath !== 'string' || !raw.lowerPath) {
			throw new CommandConfigError({
				message: `Expected ${itemField}.lowerPath to be a non-empty string`,
				details: { field: itemField },
			})
		}
		if (typeof raw.lastSegment !== 'string' || !raw.lastSegment) {
			throw new CommandConfigError({
				message: `Expected ${itemField}.lastSegment to be a non-empty string`,
				details: { field: itemField },
			})
		}
		const pathSegments = assertStringArray(raw.pathSegments, `${itemField}.pathSegments`)
		const keywords =
			raw.keywords === undefined
				? undefined
				: assertStringArray(raw.keywords, `${itemField}.keywords`)
		const paramKeys = assertStringArray(raw.paramKeys, `${itemField}.paramKeys`)
		if (!raw.locales || typeof raw.locales !== 'object' || Array.isArray(raw.locales)) {
			throw new CommandConfigError({
				message: `Expected ${itemField}.locales to be a locale record`,
				details: { field: itemField },
			})
		}
		const locales: Record<string, CommandSearchCorpusLocaleText> = {}
		for (const [loc, textRaw] of Object.entries(raw.locales)) {
			const normLocale = normalizeSearchLocale(loc)
			if (!textRaw || typeof textRaw !== 'object' || Array.isArray(textRaw)) {
				throw new CommandConfigError({
					message: `Expected ${itemField}.locales["${loc}"] to be a text record`,
					details: { field: itemField },
				})
			}
			const { title, description } = textRaw as Partial<CommandSearchCorpusLocaleText>
			if (typeof description !== 'string') {
				throw new CommandConfigError({
					message: `Expected ${itemField}.locales["${loc}"].description to be a string`,
					details: { field: itemField },
				})
			}
			if (title !== undefined && typeof title !== 'string') {
				throw new CommandConfigError({
					message: `Expected ${itemField}.locales["${loc}"].title to be a string when provided`,
					details: { field: itemField },
				})
			}
			locales[normLocale] = Object.freeze({
				...(title !== undefined ? { title } : {}),
				description,
			})
		}
		if (!locales.en) {
			throw new CommandConfigError({
				message: `Expected ${itemField}.locales to include canonical "en" text`,
				details: { field: itemField },
			})
		}
		entries.push(
			Object.freeze({
				lowerPath: raw.lowerPath,
				lastSegment: raw.lastSegment,
				pathSegments,
				...(keywords !== undefined ? { keywords } : {}),
				paramKeys,
				locales: Object.freeze(locales),
			}),
		)
	}
	return Object.freeze({
		schemaVersion: 1,
		entries: Object.freeze(entries),
	})
}

function corpusEntryIdentity(entry: CommandSearchCorpusEntry): string {
	const en = entry.locales.en!
	return [
		entry.lowerPath,
		entry.pathSegments.join('\x1f'),
		entry.keywords?.join('\x1f') ?? '',
		entry.paramKeys.join('\x1f'),
		en.title ?? '',
		en.description,
	].join('\x1e')
}

/** Deterministically merge and deduplicate multiple `CommandSearchCorpus` fragments into one corpus. */
export function mergeCommandSearchCorpora(
	corpora: readonly CommandSearchCorpus[],
): CommandSearchCorpus {
	const mergedByKey = new Map<
		string,
		{
			base: CommandSearchCorpusEntry
			locales: Record<string, CommandSearchCorpusLocaleText>
		}
	>()
	for (const rawCorpus of corpora) {
		const corpus = validateCommandSearchCorpus(rawCorpus, 'corpus')
		for (const entry of corpus.entries) {
			const id = corpusEntryIdentity(entry)
			const existing = mergedByKey.get(id)
			if (!existing) {
				mergedByKey.set(id, {
					base: entry,
					locales: { ...entry.locales },
				})
			} else {
				for (const [loc, text] of Object.entries(entry.locales)) {
					if (!existing.locales[loc]) existing.locales[loc] = text
				}
			}
		}
	}
	const sorted = [...mergedByKey.entries()]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([, item]) => {
			const sortedLocales: Record<string, CommandSearchCorpusLocaleText> = {}
			for (const loc of Object.keys(item.locales).sort()) {
				sortedLocales[loc] = item.locales[loc]!
			}
			return Object.freeze({
				...item.base,
				locales: Object.freeze(sortedLocales),
			})
		})
	return Object.freeze({
		schemaVersion: 1,
		entries: Object.freeze(sorted),
	})
}

function resolveCorpusLocaleText(
	entry: CommandSearchCorpusEntry,
	normLocale: string,
): CommandSearchCorpusLocaleText {
	const direct = entry.locales[normLocale]
	if (direct) return direct
	const sep = normLocale.indexOf('-')
	if (sep > 0) {
		const base = entry.locales[normLocale.slice(0, sep)]
		if (base) return base
	}
	return entry.locales.en!
}

/**
 * Compile a pure JSON `CommandSearchCorpus` (from package prebuilds and/or local extraction)
 * into a string-interned `PrecompiledCommandSearch` using the application's tokenizer and locales.
 */
export function compileCommandSearchCorpus(
	rawCorpus: CommandSearchCorpus,
	options?: CompileCommandSearchCorpusOptions,
): PrecompiledCommandSearch {
	const corpus = validateCommandSearchCorpus(rawCorpus, 'corpus')
	if (options !== undefined) {
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw new CommandConfigError({
				message: 'Expected compileCommandSearchCorpus options to be an object',
			})
		}
		for (const key of Reflect.ownKeys(options)) {
			if (key !== 'locales' && key !== 'tokenizer') {
				throw new CommandConfigError({
					message: `Unknown compileCommandSearchCorpus option ${String(key)}`,
					details: { field: String(key) },
				})
			}
		}
		if (
			options.locales !== undefined &&
			(!Array.isArray(options.locales) ||
				options.locales.some((loc) => typeof loc !== 'string' || !loc.trim()))
		) {
			throw new CommandConfigError({
				message:
					'Expected compileCommandSearchCorpus locales to be an array of non-empty locale strings',
				details: { field: 'locales' },
			})
		}
		if (options.tokenizer !== undefined && typeof options.tokenizer !== 'function') {
			throw new CommandConfigError({
				message: 'Expected compileCommandSearchCorpus tokenizer to be a function',
				details: { field: 'tokenizer' },
			})
		}
	}

	const locales = new Set<string>(['en'])
	if (options?.locales) {
		for (const raw of options.locales) locales.add(normalizeSearchLocale(raw))
	} else {
		for (const entry of corpus.entries) {
			for (const loc of Object.keys(entry.locales)) locales.add(loc)
		}
	}

	const sourcesByLocale: Record<string, SearchDocumentSource[]> = {}
	for (const normLocale of [...locales].sort()) {
		const docs: SearchDocumentSource[] = []
		for (const entry of corpus.entries) {
			const text = resolveCorpusLocaleText(entry, normLocale)
			const doc: {
				key: object
				lowerPath: string
				lastSegment: string
				pathSegments: readonly string[]
				title?: string
				keywords?: readonly string[]
				description: string
				inputSchema: Readonly<Record<string, unknown>>
				paramKeys: readonly string[]
			} = {
				key: entry,
				lowerPath: entry.lowerPath,
				lastSegment: entry.lastSegment,
				pathSegments: entry.pathSegments,
				description: text.description,
				inputSchema: EMPTY_SCHEMA,
				paramKeys: entry.paramKeys,
			}
			if (text.title !== undefined) doc.title = text.title
			if (entry.keywords !== undefined) doc.keywords = entry.keywords
			docs.push(doc)
		}
		sourcesByLocale[normLocale] = docs
	}
	return precompileSearchSources(sourcesByLocale, options?.tokenizer)
}

function getCacheMap(tokenizer?: CommandTokenizer): WeakMap<object, Map<string, TokenizedDoc>> {
	if (!tokenizer) return defaultDocCache
	let map = customDocCaches.get(tokenizer)
	if (!map) {
		map = new WeakMap()
		customDocCaches.set(tokenizer, map)
	}
	return map
}

/** Resolve a `TokenizedDoc` from precompiled AOT artifacts or cached runtime tokenization. */
export function getTokenizedDoc(
	source: SearchDocumentSource,
	config?: SearchBuildConfig,
): TokenizedDoc {
	const locale = normalizeSearchLocale(config?.locale)
	const catalog = config?.catalog ?? 'open'
	const precompiled = config?.precompiled
	const tokenizer = config?.tokenizer

	const cacheOwner = getCacheMap(tokenizer)
	const byLocale = cacheOwner.get(source.key)
	const cached = byLocale?.get(locale)
	if (cached !== undefined) return cached

	let doc: TokenizedDoc | undefined
	if (precompiled) {
		const bucket = resolvePrecompiledBucket(precompiled, locale)
		const fingerprint = computeSourceFingerprint(source)
		const record = bucket?.[fingerprint]
		if (record) {
			doc = hydratePrecompiledDoc(source, record, precompiled.terms)
		} else if (catalog === 'fixed') {
			throw new CommandConfigError({
				message: `Command "${source.lowerPath}" (locale "${locale}") is missing from prebuilt search artifact on a fixed-catalog Host`,
				details: { field: 'prebuild' },
			})
		}
	}

	doc ??= tokenizeDocument(source, locale, tokenizer)

	if (Object.isFrozen(source.key)) {
		let localeMap = byLocale
		if (!localeMap) {
			localeMap = new Map()
			cacheOwner.set(source.key, localeMap)
		}
		localeMap.set(locale, doc)
	}
	return doc
}

/** Build an immutable 4-field BM25F search index over a snapshot of commands. */
export function buildSearchIndex<T>(
	items: readonly T[],
	toSource: (item: T) => SearchDocumentSource,
	config?: SearchBuildConfig,
): SearchIndex<T> {
	const locale = normalizeSearchLocale(config?.locale)
	const entries: SearchIndexEntry<T>[] = []
	const postings = new Map<string, SearchIndexEntry<T>[]>()
	const byLowerPath = new Map<string, SearchIndexEntry<T>[]>()
	const byLastSegment = new Map<string, SearchIndexEntry<T>[]>()

	let totalDescLen = 0
	let totalParamLen = 0

	for (const item of items) {
		const doc = getTokenizedDoc(toSource(item), config)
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

	const cjkTerms: string[] = []
	let maxCjkTermLen = 0
	for (const key of postings.keys()) {
		if (HAN_CHAR_RE.test(key)) {
			cjkTerms.push(key)
			const charLen = Array.from(key).length
			if (charLen > maxCjkTermLen) maxCjkTermLen = charLen
		}
	}

	const size = entries.length
	return Object.freeze({
		entries,
		postings,
		byLowerPath,
		byLastSegment,
		cjkTerms: Object.freeze(cjkTerms),
		maxCjkTermLen,
		avgDescLen: size > 0 ? totalDescLen / size : 0,
		avgParamLen: size > 0 ? totalParamLen / size : 0,
		size,
		locale,
		...(config?.tokenizer ? { tokenizer: config.tokenizer } : {}),
	})
}

interface QueryTokenEntry {
	readonly text: string
	/** True when `text` is >=2 Han chars or came from an explicit 1-char Han query run (eligible for intra-word expansion). */
	readonly allowSubword: boolean
}

/**
 * Segment a CJK query span using Longest-Match against the corpus lexicon first (so Serverless
 * Workers without Jieba still recognize Jieba-prebuilt domain words like `小红书` or `热力图`),
 * falling back to `Intl.Segmenter` on out-of-vocabulary spans.
 */
function segmentQueryHanSpan<T>(hanRun: string, index: SearchIndex<T>): QueryTokenEntry[] {
	const chars = Array.from(hanRun)
	const singleCharRun = chars.length === 1
	const toEntries = (words: Iterable<string>): QueryTokenEntry[] => {
		const entries: QueryTokenEntry[] = []
		for (const word of words) {
			entries.push({
				text: word,
				allowSubword: singleCharRun || Array.from(word).length >= 2,
			})
		}
		return entries
	}
	if (index.tokenizer) {
		return toEntries(segmentScriptlessText(hanRun, index.locale, index.tokenizer))
	}
	if (chars.length <= 1 || index.maxCjkTermLen < 2) {
		return toEntries(segmentScriptlessText(hanRun, index.locale))
	}
	const maxLen = Math.min(index.maxCjkTermLen, chars.length)
	const out = new Map<string, boolean>()
	let pos = 0
	let oovStart = 0

	const record = (word: string, allowSubword: boolean) => {
		out.set(word, (out.get(word) ?? false) || allowSubword)
	}

	const flushOov = (end: number) => {
		if (end <= oovStart) return
		const span = chars.slice(oovStart, end).join('')
		for (const word of segmentScriptlessText(span, index.locale)) {
			record(word, Array.from(word).length >= 2)
		}
	}

	while (pos < chars.length) {
		let matchedLen = 0
		let matchedWord = ''
		const upper = Math.min(maxLen, chars.length - pos)
		for (let len = upper; len >= 2; len--) {
			const candidate = chars.slice(pos, pos + len).join('')
			if (index.postings.has(candidate)) {
				matchedLen = len
				matchedWord = candidate
				break
			}
		}
		if (matchedLen >= 2) {
			flushOov(pos)
			record(matchedWord, true)
			pos += matchedLen
			oovStart = pos
		} else {
			pos++
		}
	}
	flushOov(chars.length)
	return [...out.entries()].map(([text, allowSubword]) => ({ text, allowSubword }))
}

function tokenizeQuery<T>(query: string, index: SearchIndex<T>): QueryTokenEntry[] {
	const raw = new Map<string, boolean>()
	const addWord = (word: string, allowSubword = false) => {
		raw.set(word, (raw.get(word) ?? false) || allowSubword)
	}
	const addId = (segment: string) => {
		const tmp = new Set<string>()
		addIdentifierTokens(segment, tmp)
		for (const word of tmp) addWord(word, false)
	}

	const runs = query.match(WORD_RUN_RE)
	if (runs) {
		for (const run of runs) {
			if (!SCRIPTLESS_RE.test(run)) {
				addId(run)
				continue
			}
			const segments = run.match(SCRIPT_SPLIT_RE)
			if (!segments) continue
			for (const segment of segments) {
				if (HAN_CHAR_RE.test(segment)) {
					for (const entry of segmentQueryHanSpan(segment, index)) {
						addWord(entry.text, entry.allowSubword)
					}
				} else if (SCRIPTLESS_RE.test(segment)) {
					for (const word of segmentScriptlessText(segment, index.locale, index.tokenizer)) {
						addWord(word, false)
					}
				} else {
					addId(segment)
				}
			}
		}
	} else {
		const symbol = normalizePhrase(query)
		if (symbol) addWord(symbol, false)
	}

	const tokens = [...raw.entries()].map(([text, allowSubword]) => ({ text, allowSubword }))
	const isStop = (token: string) => QUERY_STOP_WORDS.has(token) || CJK_STOP_WORDS.has(token)
	const hasNonStop = tokens.some((entry) => !isStop(entry.text))
	return hasNonStop ? tokens.filter((entry) => !isStop(entry.text)) : tokens
}

function fieldMatchWeight(
	field: FieldTokens,
	exactQuery: string,
	stemKey: string,
	subwordMatches?: readonly string[],
): number {
	if (field.exact.has(exactQuery)) return 1
	if (stemKey !== exactQuery) {
		if (field.exact.has(stemKey) || field.singularOnly?.has(stemKey)) return SINGULAR_DISCOUNT
	} else if (field.singularOnly?.has(exactQuery)) {
		return SINGULAR_DISCOUNT
	}
	if (subwordMatches) {
		for (const expanded of subwordMatches) {
			if (field.exact.has(expanded)) return SUBWORD_DISCOUNT
		}
	}
	return 0
}

interface CompiledQueryToken {
	readonly text: string
	readonly stemKey: string
	readonly idf: number
	/** Intra-word CJK matches when an unindexed short CJK root appears inside a dictionary word. */
	readonly subwords?: readonly string[]
}

interface Match<T> {
	readonly item: T
	readonly uniqueExactId: boolean
	readonly contentHits: number
	readonly exact: number
	readonly score: number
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
		compareOrder(a.item, b.item)
	)
}

/** Rank matching entries from a SearchIndex using 4-field BM25F and bounded path-substring fallback. */
export function rankSearchIndex<T>(
	index: SearchIndex<T>,
	options: SearchIndexOptions<T>,
): RankedSearchResult<T> {
	const { query, limit, compareOrder, filter, scopedEntries } = options
	if (index.size === 0 || !query || limit <= 0) return { items: [] }

	const lowerQuery = normalizePhrase(query)
	if (!lowerQuery) return { items: [] }

	const queryTokens = tokenizeQuery(query, index)
	const compiledPrimary: CompiledQueryToken[] = queryTokens.map(({ text, allowSubword }) => {
		const stemKey = singularizeNoun(text) ?? text
		const directDf = index.postings.get(stemKey)?.length ?? 0
		if (directDf > 0) {
			const idf = Math.log(1 + (index.size - directDf + 0.5) / (directDf + 0.5))
			return { text, stemKey, idf }
		}
		if (allowSubword && HAN_CHAR_RE.test(text) && index.cjkTerms.length > 0) {
			const subwords = index.cjkTerms.filter((term) => term.includes(text))
			if (subwords.length > 0) {
				const matchedDocs = new Set<SearchIndexEntry<T>>()
				for (const sw of subwords) {
					const posting = index.postings.get(sw)
					if (posting) {
						for (const entry of posting) matchedDocs.add(entry)
					}
				}
				const df = matchedDocs.size
				const idf = df > 0 ? Math.log(1 + (index.size - df + 0.5) / (df + 0.5)) : 0
				return { text, stemKey, idf, subwords }
			}
		}
		return { text, stemKey, idf: 0 }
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
			const keys = qt.subwords ?? [qt.stemKey]
			for (const key of keys) {
				const posting = index.postings.get(key)
				if (!posting) continue
				if (!filter && posting.length === index.size) {
					scanAll = true
					break
				}
				for (const entry of posting) {
					if (isAllowed(entry)) matched.add(entry)
				}
			}
			if (scanAll) break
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
	const best: Match<T>[] = []
	let cutoff: Match<T> | undefined

	for (const entry of candidates) {
		const { doc } = entry
		let contentHits = 0
		let bm25f = 0
		let score = 0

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
			const pathTf = fieldMatchWeight(doc.pathField, qt.text, qt.stemKey, qt.subwords)
			if (pathTf > 0) combined += PATH_WEIGHT * pathTf

			const metaTf = fieldMatchWeight(doc.metaField, qt.text, qt.stemKey, qt.subwords)
			if (metaTf > 0) combined += META_WEIGHT * metaTf

			if (avgDescLen > 0) {
				const descTf = fieldMatchWeight(doc.descField, qt.text, qt.stemKey, qt.subwords)
				if (descTf > 0) {
					combined +=
						(DESC_WEIGHT * descTf) / (1 - DESC_B + DESC_B * (doc.descField.length / avgDescLen))
				}
			}

			if (avgParamLen > 0) {
				const paramTf = fieldMatchWeight(doc.paramField, qt.text, qt.stemKey, qt.subwords)
				if (paramTf > 0) {
					combined +=
						(PARAM_WEIGHT * paramTf) /
						(1 - PARAM_B + PARAM_B * (doc.paramField.length / avgParamLen))
				}
			}

			if (combined > 0) {
				bm25f += qt.idf * (((BM25_K1 + 1) * combined) / (BM25_K1 + combined))
				contentHits++
			}
		}

		score += BM25_SCALE * bm25f

		if (score === 0 && exact === 0) continue
		const hit: Match<T> = {
			item: entry.item,
			uniqueExactId,
			contentHits,
			exact,
			score,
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
	const topMatch: SearchTopMatch | undefined = top
		? Object.freeze({
				exactId: top.uniqueExactId,
				queryTerms: compiledPrimary.length,
				matchedTerms: top.contentHits,
				runnerUpTerms: second ? second.contentHits : 0,
			})
		: undefined
	return {
		items: ordered.slice(0, limit).map((hit) => hit.item),
		...(topMatch ? { topMatch } : {}),
	}
}

export function searchIndex<T>(index: SearchIndex<T>, options: SearchIndexOptions<T>): T[] {
	return rankSearchIndex(index, options).items
}
