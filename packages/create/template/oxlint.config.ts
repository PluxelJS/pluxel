import type { OxlintConfig } from 'vite-plus/lint'

export default {
	env: { builtin: true },
	plugins: ['typescript', 'unicorn', 'import', 'promise', 'react', 'vitest'],
	categories: {
		correctness: 'error',
		suspicious: 'error',
		perf: 'error',
	},
	ignorePatterns: [
		'**/dist/**',
		'**/*.typecheck.{ts,tsx,mts,cts}',
		'.ci/pluxel/**',
		'.pnpmfile.cjs',
		'pluxel.pnpmfile.cjs',
	],
	rules: {
		'eslint/no-unused-vars': 'warn',
		'import/no-unassigned-import': 'off',
		'react/exhaustive-deps': 'error',
		'react/react-in-jsx-scope': 'off',
		'react/rules-of-hooks': 'error',
	},
} satisfies OxlintConfig
