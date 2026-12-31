import picomatch from 'picomatch'
import { lintSource } from '../lint/checker.ts'
import { mayTriggerSourceLint } from '../lint/rule-set.ts'
import type { PluxelLintGroups } from '../lint/lint-groups.ts'
import { normalizePatterns, parseSource } from './ast.ts'
import type { ViteCompatPlugin } from './compat.ts'

const sourceExtension = /\.(?:[jt]sx?|[cm][jt]s)$/
const resourceQueries = ['raw', 'url', 'worker', 'sharedworker']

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
