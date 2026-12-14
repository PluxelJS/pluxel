import type { OxlintConfig } from 'vite-plus/lint'

/** Shared Oxlint baseline for Pluxel workspaces and standalone plugin packages. */
export function pluxelOxlintConfig(overrides: Partial<OxlintConfig> = {}): OxlintConfig {
	const baseIgnorePatterns = [
		'**/dist/**',
		'**/*.typecheck.{ts,tsx,mts,cts}',
		'**/.pluxel/**',
		'.ci/pluxel/**',
		'.pnpmfile.cjs',
		'pluxel.pnpmfile.cjs',
	]
	const baseRules: NonNullable<OxlintConfig['rules']> = {
		'eslint/no-unused-vars': 'warn',
		'import/no-unassigned-import': 'off',
		// Paraglide #i18n/messages exports dotted keys on namespace `m` (e.g. m['plugin.status']);
		// TypeScript validates exact keys under typeCheck.
		'import/namespace': ['error', { allowComputed: true }],
		// Service declarations merge an abstract class with the installed native API.
		'typescript/no-unsafe-declaration-merging': 'off',
		// Error-suffixed APIs can be factories (TaggedError).
		'unicorn/throw-new-error': 'off',
		// Pluxel uses Vitest; keep overlapping Jest rules disabled so diagnostics come from Vitest.
		'jest/expect-expect': 'off',
		'jest/no-conditional-expect': 'off',
		'jest/no-standalone-expect': 'off',
		'jest/require-to-throw-message': 'off',
		'jest/valid-expect': 'off',
		'jest/valid-title': 'off',
		// Hooks enforcement stays on; React Compiler rules remain opt-in.
		'react/exhaustive-deps': 'error',
		'react/rules-of-hooks': 'error',
		'react/react-in-jsx-scope': 'off',
		'react/exhaustive-effect-dependencies': 'off',
		'react/globals': 'off',
		'react/immutability': 'off',
		'react/incompatible-library': 'off',
		'react/memo-dependencies': 'off',
		'react/no-deriving-state-in-effects': 'off',
		'react/preserve-manual-memoization': 'off',
		'react/refs': 'off',
		'react/set-state-in-effect': 'off',
		'react/use-memo': 'off',
	}
	return {
		...overrides,
		env: { builtin: true, ...overrides.env },
		options: { typeAware: true, typeCheck: true, ...overrides.options },
		plugins: overrides.plugins ?? ['typescript', 'unicorn', 'import', 'promise', 'react', 'vitest'],
		categories: {
			correctness: 'error',
			suspicious: 'error',
			perf: 'error',
			...overrides.categories,
		},
		ignorePatterns: [...new Set([...baseIgnorePatterns, ...(overrides.ignorePatterns ?? [])])],
		rules: {
			...baseRules,
			...overrides.rules,
		},
	} satisfies OxlintConfig
}
