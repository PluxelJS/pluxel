import { CommandConfigError, CommandNotFoundError, CommandRejectedError } from '../failures'
import { compareStrings } from '../internal/compare'
import { deepFreeze } from '../internal/freeze'
import { assertCommandPath } from '../internal/path'
import type { CommandAnnotations } from '../types'
import { renderCommandDeclarations } from './declarations'
import type { CommandManifest, CommandManifestMember } from './manifest'

export interface CommandCatalogOptions {
	/** Maximum query string length for search(). @defaultValue 256 */
	readonly maxQueryLength?: number
	/** Maximum number of items returned by search(). @defaultValue 50 */
	readonly maxSearchLimit?: number
	/** Default limit for search() when omitted. @defaultValue 10 */
	readonly defaultSearchLimit?: number
	/** Maximum number of paths accepted by get() or declarations(). @defaultValue 50 */
	readonly maxGetPaths?: number
	/** Maximum UTF-8 byte budget for responses carrying schemas or declarations. @defaultValue 262_144 */
	readonly maxResponseBytes?: number
}

export interface CommandCatalogSearchOptions {
	readonly query?: string
	readonly prefix?: string
	readonly limit?: number
	readonly includeDetails?: number
}

export interface CommandCatalogSearchItem {
	readonly path: string
	readonly description: string
	readonly annotations?: CommandAnnotations
	readonly contractHash: string
	readonly command?: CommandManifestMember
}

export interface CommandCatalogSearchResult {
	readonly items: readonly CommandCatalogSearchItem[]
	readonly hasMore: boolean
}

export interface CommandCatalogGetOptions {
	readonly paths: readonly string[]
}

export type CommandCatalogGetItem =
	| {
			readonly status: 'ok'
			readonly path: string
			readonly command: CommandManifestMember
	  }
	| {
			readonly status: 'not_found'
			readonly path: string
	  }
	| {
			readonly status: 'too_large'
			readonly path: string
			readonly bytes: number
			readonly maxBytes: number
	  }

export interface CommandCatalogDeclarationsOptions {
	readonly paths?: readonly string[]
}

export interface CommandCatalogDeclarationsResult {
	readonly digest: string
	readonly declarations: string
}

export interface CommandCatalog {
	search(options?: CommandCatalogSearchOptions): CommandCatalogSearchResult
	get(options: CommandCatalogGetOptions): readonly CommandCatalogGetItem[]
	manifest(): CommandManifest
	declarations(options?: CommandCatalogDeclarationsOptions): CommandCatalogDeclarationsResult
}

export class CatalogQueryError extends TypeError {
	override readonly name = 'CatalogQueryError'
}

const DEFAULT_MAX_QUERY_LENGTH = 256
const DEFAULT_MAX_SEARCH_LIMIT = 50
const DEFAULT_SEARCH_LIMIT = 10
const DEFAULT_MAX_GET_PATHS = 50
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024

const catalogOptionKeys = new Set([
	'maxQueryLength',
	'maxSearchLimit',
	'defaultSearchLimit',
	'maxGetPaths',
	'maxResponseBytes',
])
const searchOptionKeys = new Set(['query', 'prefix', 'limit', 'includeDetails'])
const getOptionKeys = new Set(['paths'])
const declarationsOptionKeys = new Set(['paths'])

const encoder = new TextEncoder()

function utf8Bytes(text: string): number {
	return encoder.encode(text).byteLength
}

const searchEnvelopeBytes = utf8Bytes('{"items":[],"hasMore":false}')

function positiveInt(value: unknown, field: string, fallback: number): number {
	if (value === undefined) return fallback
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
		throw new CommandConfigError({
			message: `Expected a positive integer for catalog.${field}`,
			details: { field },
		})
	}
	return value
}

function readOwnOptions(
	value: unknown,
	allowed: ReadonlySet<string>,
	label: string,
	asConfigError = false,
): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		const message = `Expected an options object for ${label}`
		throw asConfigError ? new CommandConfigError({ message }) : new CatalogQueryError(message)
	}
	const out: Record<string, unknown> = Object.create(null)
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string' || !allowed.has(key)) {
			const message = `Unknown option ${String(key)} in ${label}`
			throw asConfigError
				? new CommandConfigError({ message, details: { field: String(key) } })
				: new CatalogQueryError(message)
		}
		out[key] = (value as Record<string, unknown>)[key]
	}
	return out
}

function readQueryPath(value: unknown): string {
	try {
		assertCommandPath(value)
		return value
	} catch (error) {
		throw new CatalogQueryError(error instanceof Error ? error.message : 'Invalid command path')
	}
}

interface Token {
	readonly text: string
	readonly kind: 'word' | 'cjk-bigram' | 'cjk-unigram'
}

/**
 * Tokenize Unicode words (including ASCII camelCase/delimiters, Latin diacritics, Kana, Hangul)
 * and CJK Han runs (adjacent bigrams + unigram fallback).
 */
function tokenize(input: string): Token[] {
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
	}

	return [...seen.entries()].map(([text, kind]) => ({ text, kind }))
}

interface IndexedEntry {
	readonly index: number
	readonly member: CommandManifestMember
	readonly lowerPath: string
	readonly segments: readonly string[]
	readonly lastSegment: string
	readonly segmentTokens: ReadonlySet<string>
	readonly lastSegmentTokens: ReadonlySet<string>
	readonly textTokens: ReadonlySet<string>
	readonly memberBytes: number
	readonly summaryBytes: number
	readonly detailedItemBytes: number
}

/** Build an immutable in-memory search, exact lookup and declaration index for a compiled manifest. */
export function createCommandCatalog(
	manifest: CommandManifest,
	options?: CommandCatalogOptions,
): CommandCatalog {
	const config =
		options === undefined
			? (Object.create(null) as Record<string, unknown>)
			: readOwnOptions(options, catalogOptionKeys, 'catalog options', true)
	const maxQueryLength = positiveInt(
		config.maxQueryLength,
		'maxQueryLength',
		DEFAULT_MAX_QUERY_LENGTH,
	)
	const maxSearchLimit = positiveInt(
		config.maxSearchLimit,
		'maxSearchLimit',
		DEFAULT_MAX_SEARCH_LIMIT,
	)
	const defaultSearchLimit = Math.min(
		positiveInt(config.defaultSearchLimit, 'defaultSearchLimit', DEFAULT_SEARCH_LIMIT),
		maxSearchLimit,
	)
	const maxGetPaths = positiveInt(config.maxGetPaths, 'maxGetPaths', DEFAULT_MAX_GET_PATHS)
	const maxResponseBytes = positiveInt(
		config.maxResponseBytes,
		'maxResponseBytes',
		DEFAULT_MAX_RESPONSE_BYTES,
	)

	const byPath = new Map<string, IndexedEntry>()
	const entries: IndexedEntry[] = []
	const inverted = new Map<string, number[]>()

	for (let index = 0; index < manifest.commands.length; index++) {
		const member = manifest.commands[index]!
		const lowerPath = member.path.toLowerCase()
		const segments = member.path.split('.')
		const lastSegment = segments.at(-1)!.toLowerCase()
		const segmentTokens = new Set<string>()
		for (const segment of segments) {
			for (const token of tokenize(segment)) segmentTokens.add(token.text)
		}
		const lastSegmentTokens = new Set<string>()
		for (const token of tokenize(segments.at(-1)!)) lastSegmentTokens.add(token.text)

		const textSource = [
			member.description,
			member.annotations?.title ?? '',
			...(member.annotations?.tags ?? []),
		].join(' ')
		const textTokens = new Set<string>()
		for (const token of tokenize(textSource)) textTokens.add(token.text)

		const allTokens = new Set<string>([...segmentTokens, ...textTokens])
		for (const token of allTokens) {
			let posting = inverted.get(token)
			if (!posting) inverted.set(token, (posting = []))
			posting.push(index)
		}

		const summary = {
			path: member.path,
			description: member.description,
			...(member.annotations ? { annotations: member.annotations } : {}),
			contractHash: member.contractHash,
		}
		const entry: IndexedEntry = {
			index,
			member,
			lowerPath,
			segments,
			lastSegment,
			segmentTokens,
			lastSegmentTokens,
			textTokens,
			memberBytes: utf8Bytes(JSON.stringify(member)),
			summaryBytes: utf8Bytes(JSON.stringify(summary)),
			detailedItemBytes: utf8Bytes(JSON.stringify({ ...summary, command: member })),
		}
		entries.push(entry)
		byPath.set(member.path, entry)
	}

	let cachedFullDeclarations: CommandCatalogDeclarationsResult | undefined
	let cachedFullDeclarationsOversizedBytes: number | undefined

	function matchesPrefix(entry: IndexedEntry, prefix: string | undefined): boolean {
		if (prefix === undefined) return true
		return entry.member.path === prefix || entry.member.path.startsWith(prefix + '.')
	}

	function search(rawOptions?: CommandCatalogSearchOptions): CommandCatalogSearchResult {
		const opts =
			rawOptions === undefined
				? (Object.create(null) as Record<string, unknown>)
				: readOwnOptions(rawOptions, searchOptionKeys, 'catalog.search')
		let query: string | undefined
		if (opts.query !== undefined) {
			if (typeof opts.query !== 'string' || opts.query.length > maxQueryLength) {
				throw new CatalogQueryError(
					`catalog.search query must be a string of at most ${maxQueryLength} characters`,
				)
			}
			query = opts.query
		}
		let prefix: string | undefined
		if (opts.prefix !== undefined) {
			prefix = readQueryPath(opts.prefix)
		}

		const limit = opts.limit === undefined ? defaultSearchLimit : opts.limit
		if (
			typeof limit !== 'number' ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > maxSearchLimit
		) {
			throw new CatalogQueryError(
				`catalog.search limit must be an integer between 1 and ${maxSearchLimit}`,
			)
		}
		const includeDetails = opts.includeDetails === undefined ? 0 : opts.includeDetails
		if (
			typeof includeDetails !== 'number' ||
			!Number.isSafeInteger(includeDetails) ||
			includeDetails < 0 ||
			includeDetails > limit
		) {
			throw new CatalogQueryError(
				`catalog.search includeDetails must be an integer between 0 and ${limit}`,
			)
		}

		const trimmedQuery = query?.trim() ?? ''
		let ranked: IndexedEntry[]

		if (!trimmedQuery) {
			ranked = entries.filter((entry) => matchesPrefix(entry, prefix))
		} else {
			const lowerQuery = trimmedQuery.toLowerCase()
			const tokens = tokenize(trimmedQuery)
			// Prefer word & cjk-bigram tokens; fall back to cjk-unigram only for Han chars not covered by matched bigrams.
			const primaryTokens = tokens.filter((t) => t.kind !== 'cjk-unigram')
			const fallbackTokens = tokens.filter((t) => t.kind === 'cjk-unigram')

			const candidateSet = new Set<number>()
			for (const token of primaryTokens) {
				const posting = inverted.get(token.text)
				if (posting) for (const idx of posting) candidateSet.add(idx)
			}
			for (const token of fallbackTokens) {
				const posting = inverted.get(token.text)
				if (posting) for (const idx of posting) candidateSet.add(idx)
			}
			// Also allow substring match on exact path / dotted prefix
			for (const entry of entries) {
				if (entry.lowerPath.includes(lowerQuery)) candidateSet.add(entry.index)
			}

			const scored: {
				entry: IndexedEntry
				primaryHits: number
				fallbackHits: number
				score: number
			}[] = []
			for (const idx of candidateSet) {
				const entry = entries[idx]!
				if (!matchesPrefix(entry, prefix)) continue
				let primaryHits = 0
				let fallbackHits = 0
				let score = 0
				const coveredHanChars = new Set<string>()

				if (entry.lowerPath === lowerQuery) score += 1_000
				else if (entry.lastSegment === lowerQuery) score += 500
				else if (entry.lowerPath.startsWith(lowerQuery)) score += 250
				else if (entry.lowerPath.includes(lowerQuery)) score += 120

				for (const token of primaryTokens) {
					let matched = false
					if (entry.lastSegmentTokens.has(token.text)) {
						score += 80
						matched = true
					} else if (entry.segmentTokens.has(token.text)) {
						score += 50
						matched = true
					}
					if (entry.textTokens.has(token.text)) {
						score += token.kind === 'cjk-bigram' ? 35 : 30
						matched = true
					}
					if (matched) {
						primaryHits++
						if (token.kind === 'cjk-bigram') {
							for (const ch of token.text) coveredHanChars.add(ch)
						}
					}
				}

				for (const token of fallbackTokens) {
					if (coveredHanChars.has(token.text)) continue
					let matched = false
					if (entry.lastSegmentTokens.has(token.text)) {
						score += 18
						matched = true
					} else if (entry.segmentTokens.has(token.text)) {
						score += 12
						matched = true
					}
					if (entry.textTokens.has(token.text)) {
						score += 8
						matched = true
					}
					if (matched) fallbackHits++
				}

				if (primaryHits > 0 || fallbackHits > 0 || score > 0) {
					scored.push({ entry, primaryHits, fallbackHits, score })
				}
			}

			scored.sort(
				(a, b) =>
					b.primaryHits - a.primaryHits ||
					b.score - a.score ||
					b.fallbackHits - a.fallbackHits ||
					compareStrings(a.entry.member.path, b.entry.member.path),
			)
			ranked = scored.map((item) => item.entry)
		}

		const page = ranked.slice(0, limit)
		let usedBytes = searchEnvelopeBytes
		const items: CommandCatalogSearchItem[] = []

		for (let i = 0; i < page.length; i++) {
			const entry = page[i]!
			const { member } = entry
			const sep = items.length > 0 ? 1 : 0
			if (usedBytes + sep + entry.summaryBytes > maxResponseBytes) {
				if (items.length === 0) {
					throw new CommandRejectedError({
						reason: 'response_too_large',
						message: `Catalog search item (${usedBytes + entry.summaryBytes} bytes) exceeds maxResponseBytes (${maxResponseBytes})`,
						details: { bytes: usedBytes + entry.summaryBytes, maxBytes: maxResponseBytes },
					})
				}
				break
			}
			let attachDetail = false
			if (i < includeDetails && usedBytes + sep + entry.detailedItemBytes <= maxResponseBytes) {
				attachDetail = true
				usedBytes += sep + entry.detailedItemBytes
			} else {
				usedBytes += sep + entry.summaryBytes
			}
			items.push(
				Object.freeze({
					path: member.path,
					description: member.description,
					...(member.annotations ? { annotations: member.annotations } : {}),
					contractHash: member.contractHash,
					...(attachDetail ? { command: member } : {}),
				}),
			)
		}

		return Object.freeze({
			items: Object.freeze(items),
			hasMore: ranked.length > items.length,
		})
	}

	function readPaths(rawPaths: unknown, label: string): readonly string[] {
		if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > maxGetPaths) {
			throw new CatalogQueryError(`${label} requires 1 to ${maxGetPaths} command paths`)
		}
		const paths: string[] = []
		for (const item of rawPaths) {
			paths.push(readQueryPath(item))
		}
		return paths
	}

	function get(rawOptions: CommandCatalogGetOptions): readonly CommandCatalogGetItem[] {
		const opts = readOwnOptions(rawOptions, getOptionKeys, 'catalog.get')
		const paths = readPaths(opts.paths, 'catalog.get')
		let usedBytes = 0
		const results: CommandCatalogGetItem[] = []
		for (const path of paths) {
			const entry = byPath.get(path)
			if (!entry) {
				results.push(Object.freeze({ status: 'not_found', path }))
				continue
			}
			// Cumulative batch response byte budget.
			if (usedBytes + entry.memberBytes > maxResponseBytes) {
				results.push(
					Object.freeze({
						status: 'too_large',
						path,
						bytes: entry.memberBytes,
						maxBytes: maxResponseBytes,
					}),
				)
				continue
			}
			usedBytes += entry.memberBytes
			results.push(Object.freeze({ status: 'ok', path, command: entry.member }))
		}
		return Object.freeze(results)
	}

	function declarations(
		rawOptions?: CommandCatalogDeclarationsOptions,
	): CommandCatalogDeclarationsResult {
		const opts =
			rawOptions === undefined
				? (Object.create(null) as Record<string, unknown>)
				: readOwnOptions(rawOptions, declarationsOptionKeys, 'catalog.declarations')
		if (opts.paths === undefined) {
			if (cachedFullDeclarationsOversizedBytes !== undefined) {
				const bytes = cachedFullDeclarationsOversizedBytes
				throw new CommandRejectedError({
					reason: 'response_too_large',
					message: `Full command declarations (${bytes} bytes) exceed maxResponseBytes (${maxResponseBytes}); pass { paths } to request a subset`,
					details: { bytes, maxBytes: maxResponseBytes },
				})
			}
			if (!cachedFullDeclarations) {
				const text = renderCommandDeclarations(manifest)
				const bytes = utf8Bytes(text)
				if (bytes > maxResponseBytes) {
					cachedFullDeclarationsOversizedBytes = bytes
					throw new CommandRejectedError({
						reason: 'response_too_large',
						message: `Full command declarations (${bytes} bytes) exceed maxResponseBytes (${maxResponseBytes}); pass { paths } to request a subset`,
						details: { bytes, maxBytes: maxResponseBytes },
					})
				}
				cachedFullDeclarations = deepFreeze({ digest: manifest.digest, declarations: text })
			}
			return cachedFullDeclarations
		}
		const paths = readPaths(opts.paths, 'catalog.declarations')
		const selected: CommandManifestMember[] = []
		const seen = new Set<string>()
		for (const path of paths) {
			if (seen.has(path)) continue
			seen.add(path)
			const entry = byPath.get(path)
			if (!entry) {
				throw new CommandNotFoundError({ message: `Unknown command path "${path}"` })
			}
			selected.push(entry.member)
		}
		const text = renderCommandDeclarations({ digest: manifest.digest, commands: selected })
		const bytes = utf8Bytes(text)
		if (bytes > maxResponseBytes) {
			throw new CommandRejectedError({
				reason: 'response_too_large',
				message: `Command declarations (${bytes} bytes) exceed maxResponseBytes (${maxResponseBytes})`,
				details: { bytes, maxBytes: maxResponseBytes },
			})
		}
		return deepFreeze({ digest: manifest.digest, declarations: text })
	}

	return Object.freeze({
		search,
		get,
		manifest: () => manifest,
		declarations,
	})
}
