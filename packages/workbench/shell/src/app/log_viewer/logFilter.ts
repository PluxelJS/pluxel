import type { RuntimeLogLine } from '../../runtime'
import { formatLineForCopy, messageToText, stripAnsi } from './logFormatting'
import {
	bucketForLogLevel,
	type LogLevelBucket,
	type LogLevelBucketCounts,
	type LogStreamStore,
} from './logStreamStore'

export type LogLevelFilterState = Readonly<Record<LogLevelBucket, boolean>>

export const ALL_LOG_LEVELS: LogLevelFilterState = Object.freeze({
	error: true,
	warning: true,
	info: true,
	debug: true,
})

export const PROBLEM_LOG_LEVELS: LogLevelFilterState = Object.freeze({
	error: true,
	warning: true,
	info: false,
	debug: false,
})

export function hasLevelFilter(levels: LogLevelFilterState): boolean {
	return !(levels.error && levels.warning && levels.info && levels.debug)
}

export function isProblemsOnlyFilter(levels: LogLevelFilterState): boolean {
	return levels.error && levels.warning && !levels.info && !levels.debug
}

export type CompiledLogSearch = Readonly<{
	active: boolean
	error: string | null
	highlight: RegExp | null
	matches(line: RuntimeLogLine): boolean
}>

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function searchableText(line: RuntimeLogLine): string {
	const parts: string[] = [stripAnsi(messageToText(line))]
	if (line.name) parts.push(line.name)
	if (line.category?.length) parts.push(line.category.join('.'))
	if (line.context) parts.push(line.context)
	if (line.error && typeof line.error === 'object' && 'message' in line.error) {
		const msg = (line.error as { message?: unknown }).message
		if (typeof msg === 'string') parts.push(msg)
	}
	return parts.join('\n')
}

export function compileLogSearch(
	query: string,
	options: { regex: boolean; caseSensitive: boolean },
): CompiledLogSearch {
	const trimmed = query.trim()
	if (!trimmed) {
		return { active: false, error: null, highlight: null, matches: () => true }
	}
	const flags = options.caseSensitive ? 'g' : 'gi'
	if (options.regex) {
		try {
			const testRe = new RegExp(trimmed, options.caseSensitive ? '' : 'i')
			const highlight = new RegExp(trimmed, flags)
			return {
				active: true,
				error: null,
				highlight,
				matches: (line) => testRe.test(searchableText(line)),
			}
		} catch (error) {
			return {
				active: true,
				error: error instanceof Error ? error.message : String(error),
				highlight: null,
				matches: () => true,
			}
		}
	}
	const needle = options.caseSensitive ? trimmed : trimmed.toLowerCase()
	const highlight = new RegExp(escapeRegExp(trimmed), flags)
	return {
		active: true,
		error: null,
		highlight,
		matches: (line) => {
			const haystack = searchableText(line)
			return options.caseSensitive
				? haystack.includes(needle)
				: haystack.toLowerCase().includes(needle)
		},
	}
}

export function createFilteredLogStore(
	source: LogStreamStore,
	levels: LogLevelFilterState,
	search: CompiledLogSearch,
): Readonly<{ store: LogStreamStore; filtered: boolean }> {
	const levelActive = hasLevelFilter(levels)
	const searchActive = search.active && !search.error
	if (!levelActive && !searchActive) {
		return { store: source, filtered: false }
	}

	const indices: number[] = []
	const counts: Record<LogLevelBucket, number> = { error: 0, warning: 0, info: 0, debug: 0 }
	const total = source.length
	for (let i = 0; i < total; i++) {
		const line = source.get(i)
		if (!line) continue
		const bucket = bucketForLogLevel(line.level)
		if (levelActive && !levels[bucket]) continue
		if (searchActive && !search.matches(line)) continue
		indices.push(i)
		counts[bucket]++
	}

	const version = source.getVersion()
	const view: LogStreamStore = {
		get length() {
			return indices.length
		},
		get(index: number) {
			const mapped = indices[index]
			return mapped === undefined ? undefined : source.get(mapped)
		},
		getVersion: () => version,
		subscribe: (listener) => source.subscribe(listener),
		toArray: () => {
			const out: RuntimeLogLine[] = []
			for (const mapped of indices) {
				const line = source.get(mapped)
				if (line) out.push(line)
			}
			return out
		},
		getLevelCounts: (): LogLevelBucketCounts => ({ ...counts }),
	}
	return { store: view, filtered: true }
}

export function formatStoreLogsForExport(
	store: LogStreamStore,
	options: { showName?: boolean; showCategory?: boolean },
): string {
	const lines: string[] = []
	const fmtOpts = {
		showName: Boolean(options.showName),
		showCategory: Boolean(options.showCategory),
	}
	for (let i = 0; i < store.length; i++) {
		const line = store.get(i)
		if (!line) continue
		lines.push(formatLineForCopy(line, fmtOpts))
	}
	return lines.join('\n')
}
