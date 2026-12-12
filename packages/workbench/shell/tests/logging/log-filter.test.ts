import { parsePluginNodeReference, type PluginNodeAddress } from '@pluxel/core'
import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RuntimeLogLine } from '../../src/runtime'
import {
	ALL_LOG_LEVELS,
	PROBLEM_LOG_LEVELS,
	compileLogSearch,
	createFilteredLogStore,
	formatStoreLogsForExport,
} from '../../src/app/log_viewer/logFilter'
import {
	messageToText,
	renderAnsi,
	serializeLogValue,
	stripAnsi,
} from '../../src/app/log_viewer/logFormatting'
import { createLogStreamStore } from '../../src/app/log_viewer/logStreamStore'
import { buildLogsHref, validateLogsSearch } from '../../src/app/router/logsSearch'
import { buildPluginLogsHref } from '../../src/workbench/paths'

function makeLine(
	seq: number,
	level: RuntimeLogLine['level'],
	msg: string,
	extra?: Partial<RuntimeLogLine>,
): RuntimeLogLine {
	return {
		streamId: 'default',
		epoch: 1,
		seq: String(seq),
		ts: 1700000000000 + seq * 1000,
		level,
		category: ['plugin', 'demo'],
		msg,
		...extra,
	}
}

describe('logStreamStore level counts and client-side filtering', () => {
	it('maintains incremental level bucket counts on append, overflow, and clear', () => {
		const store = createLogStreamStore(4)
		store.append([
			makeLine(1, 'info', 'boot'),
			makeLine(2, 'warning', 'slow query'),
			makeLine(3, 'error', 'timeout'),
			makeLine(4, 'debug', 'trace detail'),
		])
		expect(store.getLevelCounts()).toEqual({ error: 1, warning: 1, info: 1, debug: 1 })

		// Overflow drops seq 1 (info) and appends seq 5 (fatal -> error)
		store.append([makeLine(5, 'fatal', 'crash')])
		expect(store.length).toBe(4)
		expect(store.getLevelCounts()).toEqual({ error: 2, warning: 1, info: 0, debug: 1 })

		store.clear()
		expect(store.getLevelCounts()).toEqual({ error: 0, warning: 0, info: 0, debug: 0 })
	})

	it('returns source store directly with zero scan when no filter is active', () => {
		const store = createLogStreamStore(10)
		store.append([makeLine(1, 'info', 'hello')])
		const search = compileLogSearch('', { regex: false, caseSensitive: false })
		const result = createFilteredLogStore(store, ALL_LOG_LEVELS, search)
		expect(result.filtered).toBe(false)
		expect(result.store).toBe(store)
	})

	it('filters by problem levels and keyword/regex/case-sensitivity', () => {
		const store = createLogStreamStore(20)
		store.append([
			makeLine(1, 'info', 'Connected to Redis'),
			makeLine(2, 'warning', 'Retry attempt 2 for Webhook'),
			makeLine(3, 'error', 'Failed to connect: ETIMEDOUT', { name: 'Gateway' }),
			makeLine(4, 'debug', 'payload size=128'),
		])

		const problems = createFilteredLogStore(
			store,
			PROBLEM_LOG_LEVELS,
			compileLogSearch('', { regex: false, caseSensitive: false }),
		)
		expect(problems.filtered).toBe(true)
		expect(problems.store.length).toBe(2)
		expect(problems.store.get(0)?.seq).toBe('2')
		expect(problems.store.get(1)?.seq).toBe('3')

		const regexSearch = compileLogSearch('attempt \\d+|ETIMEDOUT', {
			regex: true,
			caseSensitive: true,
		})
		expect(regexSearch.error).toBeNull()
		const matched = createFilteredLogStore(store, ALL_LOG_LEVELS, regexSearch)
		expect(matched.store.length).toBe(2)

		const invalidRegex = compileLogSearch('[unclosed', { regex: true, caseSensitive: false })
		expect(invalidRegex.error).toBeTruthy()
		const fallback = createFilteredLogStore(store, ALL_LOG_LEVELS, invalidRegex)
		expect(fallback.filtered).toBe(false)
		expect(fallback.store).toBe(store)
	})

	it('formats visible store rows for copy/export', () => {
		const store = createLogStreamStore(10)
		store.append([makeLine(1, 'error', 'boom', { name: 'Audit' })])
		const exported = formatStoreLogsForExport(store, { showName: true, showCategory: false })
		expect(exported).toContain('ERROR')
		expect(exported).toContain('Audit')
		expect(exported).toContain('boom')
	})

	it('validates and preserves trimmed search query q in logsSearch hrefs', () => {
		expect(validateLogsSearch({ q: '  ETIMEDOUT  ' })).toEqual({ q: 'ETIMEDOUT' })
		expect(validateLogsSearch({ q: '   ' })).toEqual({})
		expect(validateLogsSearch({ q: 500 })).toEqual({ q: '500' })
		expect(
			buildLogsHref({
				level: 'problems',
				q: '  retry failed  ',
			}),
		).toBe('/logs?level=problems&q=retry+failed')
		expect(buildLogsHref({ q: '   ' })).toBe('/logs')
	})

	it('renders ANSI as escaped React text and removes OSC hyperlinks with BEL or ST endings', () => {
		const text =
			'\x1b]8;;https://example.test\x1b\\<img src=x onerror=alert(1)>\x1b]8;;\x07\x1b[31mred\x1b[0m'
		expect(stripAnsi(text)).toBe('<img src=x onerror=alert(1)>red')
		const markup = renderToStaticMarkup(
			createElement(Fragment, null, renderAnsi(text, ['black', 'red'])),
		)
		expect(markup).toContain('&lt;img')
		expect(markup).not.toContain('<img')
		expect(markup).not.toContain('https://example.test')
		expect(markup).toContain('color:red')
	})

	it('formats structured message values without failing on bigint or circular payloads', () => {
		const line = makeLine(1, 'info', 'hello\nworld', {
			category: ['plugin', 'test'],
			props: { count: 3 },
			raw: { source: 'test' },
		})
		const circular: Record<string, unknown> = { count: 3n }
		circular.self = circular
		expect(() => messageToText({ ...line, msg: '', message: ['payload ', circular] })).not.toThrow()
		expect(serializeLogValue(circular)).toContain('[Circular]')
	})

	it('round-trips canonical default and fork plugin log URLs and rejects invalid explicit filters', () => {
		const owner: PluginNodeAddress = {
			definition: {
				entry: { kind: 'package-root', packageName: '@test/orders' },
				exportName: 'OrdersPlugin',
			},
			variant: 'fork',
			forkId: 'east-a',
		}
		for (const target of [owner, { definition: owner.definition, variant: 'default' as const }]) {
			const url = new URL(buildPluginLogsHref(target), 'https://workbench.invalid')
			expect(url.pathname).toBe('/logs')
			expect(url.hash).toBe('')
			const search = validateLogsSearch(Object.fromEntries(url.searchParams))
			expect(parsePluginNodeReference(search.plugin!)).toEqual(target)
		}
		expect(validateLogsSearch({})).toEqual({})
		for (const plugin of ['', 'OrdersPlugin', ['a'], 42, ' package:@test/orders::OrdersPlugin'])
			expect(() => validateLogsSearch({ plugin })).toThrow(TypeError)
	})
})
