import { CommandConfigError, CommandNotFoundError, CommandRejectedError } from '../failures'
import { comparePaths } from '../internal/compare'
import { assertCommandPath } from '../internal/path'
import {
	buildSearchIndex,
	searchIndex,
	type SearchDocumentSource,
	type SearchIndexEntry,
} from '../internal/search'
import type { PublishedCommandAnnotations } from '../types'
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
	/** UTF-8 budget for search/get JSON or declaration source. Explicit manifest export is unbounded. @defaultValue 262_144 */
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
	readonly title?: string
	readonly description: string
	readonly annotations: PublishedCommandAnnotations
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
const pathOptionKeys = new Set(['paths'])

const encoder = new TextEncoder()

function utf8Bytes(text: string): number {
	return encoder.encode(text).byteLength
}

const searchEnvelopeBytes = utf8Bytes('{"items":[],"hasMore":false}')
const commandFieldBytes = utf8Bytes(',"command":')
// Paths contain only unescaped ASCII segments. Count the fixed parts of each lookup envelope once.
const foundBytes = utf8Bytes('{"status":"ok","path":""}') + commandFieldBytes
const missingBytes = utf8Bytes('{"status":"not_found","path":""}')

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

interface IndexedEntry {
	readonly member: CommandManifestMember
	readonly memberBytes: number
	readonly fallbackBytes: number
	readonly summaryBytes: number
	readonly detailedItemBytes: number
}

function compareIndexedEntries(left: IndexedEntry, right: IndexedEntry): number {
	return comparePaths(left.member.path, right.member.path)
}

function staticSearchSource(entry: IndexedEntry): SearchDocumentSource {
	const { member } = entry
	const segments = member.path.split('.')
	return {
		key: member,
		lowerPath: member.path.toLowerCase(),
		lastSegment: segments.at(-1)!.toLowerCase(),
		pathSegments: segments,
		...(member.title !== undefined ? { title: member.title } : {}),
		...(member.keywords !== undefined ? { keywords: member.keywords } : {}),
		description: member.description,
		inputSchema: member.inputSchema,
	}
}

// The manifest uses segment order, so a whole group can be read from one contiguous range.
function* groupEntries(entries: readonly SearchIndexEntry<IndexedEntry>[], prefix: string) {
	let low = 0
	let high = entries.length
	while (low < high) {
		const mid = Math.floor((low + high) / 2)
		if (comparePaths(entries[mid]!.item.member.path, prefix) < 0) low = mid + 1
		else high = mid
	}
	const group = prefix + '.'
	for (let i = low; i < entries.length; i++) {
		const entry = entries[i]!
		if (entry.item.member.path !== prefix && !entry.item.member.path.startsWith(group)) break
		yield entry
	}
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
	const defaultSearchLimit = positiveInt(
		config.defaultSearchLimit,
		'defaultSearchLimit',
		Math.min(DEFAULT_SEARCH_LIMIT, maxSearchLimit),
	)
	if (defaultSearchLimit > maxSearchLimit) {
		throw new CommandConfigError({
			message: 'catalog.defaultSearchLimit cannot exceed catalog.maxSearchLimit',
			details: { field: 'defaultSearchLimit' },
		})
	}
	const maxGetPaths = positiveInt(config.maxGetPaths, 'maxGetPaths', DEFAULT_MAX_GET_PATHS)
	const maxResponseBytes = positiveInt(
		config.maxResponseBytes,
		'maxResponseBytes',
		DEFAULT_MAX_RESPONSE_BYTES,
	)

	const byPath = new Map<string, IndexedEntry>()
	const entries: IndexedEntry[] = []

	for (const member of manifest.commands) {
		const summary = {
			path: member.path,
			...(member.title !== undefined ? { title: member.title } : {}),
			description: member.description,
			annotations: member.annotations,
			contractHash: member.contractHash,
		}
		const memberBytes = utf8Bytes(JSON.stringify(member))
		const summaryBytes = utf8Bytes(JSON.stringify(summary))
		const entry: IndexedEntry = {
			member,
			memberBytes,
			fallbackBytes: JSON.stringify({
				status: 'too_large',
				path: member.path,
				bytes: memberBytes,
				maxBytes: maxResponseBytes,
			}).length,
			summaryBytes,
			detailedItemBytes: summaryBytes + commandFieldBytes + memberBytes,
		}
		entries.push(entry)
		byPath.set(member.path, entry)
	}

	const index = buildSearchIndex(entries, staticSearchSource)

	function tooLarge(label: string, bytes: number, hint: string) {
		return new CommandRejectedError({
			reason: 'response_too_large',
			message: `${label} (${bytes} bytes) exceeds maxResponseBytes (${maxResponseBytes}); ${hint}`,
			details: { bytes, maxBytes: maxResponseBytes },
		})
	}

	function find(query: string, prefix: string | undefined, count: number): IndexedEntry[] {
		const group = prefix ? groupEntries(index.entries, prefix) : undefined
		if (!query) {
			if (!group) return entries.slice(0, count)
			const page: IndexedEntry[] = []
			for (const entry of group) {
				page.push(entry.item)
				if (page.length === count) break
			}
			return page
		}
		return searchIndex(index, {
			query,
			limit: count,
			compareOrder: compareIndexedEntries,
			...(group !== undefined ? { scopedEntries: group } : {}),
		})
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

		// Keep one additional hit for hasMore, including when the byte budget cuts the page short.
		const ranked = find(query?.trim() ?? '', prefix, limit + 1)
		if (maxResponseBytes < searchEnvelopeBytes)
			throw tooLarge('Catalog search', searchEnvelopeBytes, 'increase maxResponseBytes')
		let usedBytes = searchEnvelopeBytes
		const items: CommandCatalogSearchItem[] = []

		for (let i = 0; i < ranked.length && i < limit; i++) {
			const entry = ranked[i]!
			const { member } = entry
			const sep = items.length > 0 ? 1 : 0
			if (usedBytes + sep + entry.summaryBytes > maxResponseBytes) {
				if (items.length === 0) {
					throw tooLarge(
						'Catalog search item',
						usedBytes + entry.summaryBytes,
						'increase maxResponseBytes',
					)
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
					...(member.title !== undefined ? { title: member.title } : {}),
					description: member.description,
					annotations: member.annotations,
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
		const opts = readOwnOptions(rawOptions, pathOptionKeys, 'catalog.get')
		const paths = readPaths(opts.paths, 'catalog.get')
		// Reserve every status first so a large schema cannot crowd out later paths.
		let remaining = maxResponseBytes - (paths.length + 1) // brackets and commas
		const lookups = paths.map((path) => {
			const entry = byPath.get(path)
			remaining -= entry?.fallbackBytes ?? missingBytes + path.length
			return entry
		})
		if (remaining < 0)
			throw tooLarge('Catalog lookup statuses', maxResponseBytes - remaining, 'request fewer paths')
		const results = lookups.map((entry, i): CommandCatalogGetItem => {
			const path = paths[i]!
			if (!entry) return Object.freeze({ status: 'not_found', path })
			const extra = foundBytes + path.length + entry.memberBytes - entry.fallbackBytes
			if (extra > remaining) {
				return Object.freeze({
					status: 'too_large',
					path,
					bytes: entry.memberBytes,
					maxBytes: maxResponseBytes,
				})
			}
			remaining -= extra
			return Object.freeze({ status: 'ok', path, command: entry.member })
		})
		return Object.freeze(results)
	}

	// Remember an oversized full render by byte count only, without retaining the source.
	let full: CommandCatalogDeclarationsResult | number | undefined

	function declarations(
		rawOptions?: CommandCatalogDeclarationsOptions,
	): CommandCatalogDeclarationsResult {
		const paths =
			rawOptions === undefined
				? undefined
				: readOwnOptions(rawOptions, pathOptionKeys, 'catalog.declarations').paths
		if (paths === undefined && full !== undefined) {
			if (typeof full === 'number')
				throw tooLarge('Command declarations', full, 'pass { paths } to request a smaller subset')
			return full
		}

		const commands =
			paths === undefined
				? manifest.commands
				: Array.from(new Set(readPaths(paths, 'catalog.declarations')), (path) => {
						const entry = byPath.get(path)
						if (!entry)
							throw new CommandNotFoundError({ message: `Unknown command path "${path}"` })
						return entry.member
					})
		const digest = manifest.digest
		const text = renderCommandDeclarations({ digest, commands })
		const bytes = utf8Bytes(text)
		if (bytes > maxResponseBytes) {
			if (paths === undefined) full = bytes
			throw tooLarge('Command declarations', bytes, 'pass { paths } to request a smaller subset')
		}
		const rendered = Object.freeze({ digest, declarations: text })
		if (paths === undefined) full = rendered
		return rendered
	}

	return Object.freeze({
		search,
		get,
		manifest: () => manifest,
		declarations,
	})
}
