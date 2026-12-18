import picomatch from 'picomatch'
import { lintSource } from '../lint/checker.ts'
import type { PluxelLintGroups } from '../lint/rule-set.ts'
import { normalizePatterns, parseSource } from './ast.ts'
import type { ViteCompatPlugin } from './compat.ts'

const sourceExtension = /\.(?:[jt]sx?|[cm][jt]s)$/
const resourceQueries = ['raw', 'url', 'worker', 'sharedworker']
const errorLogReceiverHint = /(?:log|dbg|debug)/i
const errorLogMethodHint = /(?:warn|error|fatal)/

/**
 * Sound zero-false-negative prefilter over all registered source lint rules.
 * Any backslash forces a full parse because escapes can spell identifiers or strings.
 */
export function mayTriggerSourceLint(code: string, lint?: PluxelLintGroups): boolean {
	if (code.includes('\\')) return true
	if (code.includes('@pluxel/core')) return true
	if (code.includes('$use') || code.includes('$spec') || code.includes('forkable')) return true
	if (code.includes('externalPlugins') && code.includes('@pluxel/host')) return true
	if (lint?.logging !== false) {
		if (code.includes('@logtape/logtape') && code.includes('getLogger')) return true
		if (errorLogReceiverHint.test(code) && errorLogMethodHint.test(code)) return true
	}
	return false
}

/** Check enabled source rules before semantic lowering. */
export function sourceLintPlugin(
	options: {
		include?: string | string[]
		exclude?: string | string[]
		lint?: PluxelLintGroups
		/** Skip re-linting exact source bytes already verified during package preflight. */
		isVerified?: (id: string, code: string) => boolean
	} = {},
): ViteCompatPlugin {
	const includes =
		options.include && picomatch(normalizePatterns(options.include, []), { dot: true })
	const excludes = picomatch(
		[
			'**/node_modules/**',
			'**/dist/**',
			'**/coverage/**',
			'**/.pluxel/**',
			'**/*.d.{ts,cts,mts}',
			'**/*.typecheck.{ts,tsx,cts,mts}',
			...normalizePatterns(options.exclude, []),
		],
		{ dot: true },
	)

	return {
		name: 'pluxel:source-lint',
		enforce: 'pre',
		transform: {
			filter: { id: /\.(?:[jt]sx?|[cm][jt]s)(?:\?.*)?$/ },
			handler(code, rawId) {
				if (rawId.startsWith('\0') || rawId.startsWith('/@id/')) return
				const [id, query] = rawId.split('?', 2) as [string, string?]
				if (!sourceExtension.test(id) || excludes(id) || (includes && !includes(id))) return
				if (query) {
					const params = new URLSearchParams(query)
					if (resourceQueries.some((flag) => params.has(flag))) return
				}
				if (options.isVerified?.(id, code)) return
				if (!mayTriggerSourceLint(code, options.lint)) return

				const { program, error } = parseSource(code, id)
				if (error) this.error(`[pluxel] ${error.message}`, error.start)
				const [issue] = lintSource(program, code, id, options.lint)
				if (issue) this.error(`[pluxel/${issue.rule}] ${issue.message}`, issue.start)
			},
		},
	}
}
