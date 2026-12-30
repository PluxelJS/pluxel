import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'
import lint from './oxlint.config'

export default defineConfig({
	lint,
	fmt: {
		useTabs: true,
		tabWidth: 2,
		printWidth: 100,
		singleQuote: true,
		jsxSingleQuote: false,
		quoteProps: 'as-needed',
		trailingComma: 'all',
		semi: false,
		arrowParens: 'always',
		bracketSameLine: false,
		bracketSpacing: true,
		sortPackageJson: false,
		ignorePatterns: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/.vite/**'],
	},
	test: {
		alias: { eventure: fileURLToPath(new URL('./src/index.ts', import.meta.url)) },
		include: ['tests/**/*.test.ts'],
	},
	pack: {
		entry: { index: 'src/index.ts' },
		exports: { devExports: 'source' },
		format: ['esm'],
		fixedExtension: true,
		dts: { tsconfig: './tsconfig.build.json' },
		clean: true,
		minify: true,
		treeshake: true,
	},
	run: {
		tasks: {
			compile: { command: 'vp pack', cache: { output: ['dist/**'] } },
			'check-tests': { command: 'vp test run', cache: true },
			'check-types': { command: 'tsrs --noEmit --pretty false', cache: true },
			check: { command: [], dependsOn: ['format:check', 'lint', 'check-types'] },
			'bench:compare': {
				command: 'node tinybench/onlyEmit.ts',
				dependsOn: ['compile'],
				cache: false,
			},
			'bench:api': {
				command: 'node tinybench/apiRegression.ts',
				dependsOn: ['compile'],
				cache: false,
			},
		},
	},
})
