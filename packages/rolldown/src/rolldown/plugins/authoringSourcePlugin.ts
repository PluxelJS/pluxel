import picomatch from 'picomatch'
import { checkAuthoring } from '../../workspace/oxlint/authoring.ts'
import type { ViteCompatPlugin } from './compat.ts'
import { normalizePatterns, parseSource } from './pluginUtils.ts'

const sourceExtension = /\.(?:[jt]sx?|[cm][jt]s)$/
const resourceQueries = ['raw', 'url', 'worker', 'sharedworker']

/** Check authoring contracts on the input to semantic lowering. */
export function authoringSourcePlugin(
	options: { include?: string | string[]; exclude?: string | string[] } = {},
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
		name: 'pluxel-authoring',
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

				const { program, error } = parseSource(code, id)
				if (error) this.error(`[pluxel] ${error.message}`, error.start)
				const [issue] = checkAuthoring(program, code, id, 'correctness')
				if (issue) this.error(`[pluxel/${issue.rule}] ${issue.message}`, issue.start)
			},
		},
	}
}
