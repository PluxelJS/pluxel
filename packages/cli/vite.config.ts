import { resolve } from 'node:path'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

const templateFrameworkManifests = [
	'packages/agent-sdk/package.json',
	'packages/core/package.json',
	'packages/rolldown/package.json',
	'packages/services/package.json',
	'packages/test/package.json',
].map((pattern) => ({ pattern, base: 'workspace' as const }))

const codeInput = [
	{
		pattern: 'packages/cli/scripts/sync-template-catalog.*',
		base: 'workspace' as const,
	},
	...templateFrameworkManifests,
	{
		pattern: 'templates/**',
		base: 'package' as const,
	},
	{
		pattern: '!templates/**/node_modules/**',
		base: 'package' as const,
	},
	{
		pattern: 'pnpm-workspace.yaml',
		base: 'workspace' as const,
	},
	{
		pattern: 'vendor/pncat/src/**',
		base: 'workspace' as const,
	},
	{
		pattern: 'vendor/pncat/package.json',
		base: 'workspace' as const,
	},
	{
		pattern: 'tsconfig.cli-build.json',
		base: 'workspace' as const,
	},
]

const resourceInput = [
	...codeInput,
	{
		pattern: 'docs/**',
		base: 'workspace' as const,
	},
	{
		pattern: '.agents/skills/pluxel-development/**',
		base: 'workspace' as const,
	},
	{
		pattern: 'vendor/pncat/LICENSE.md',
		base: 'workspace' as const,
	},
	{
		pattern: 'vendor/pncat/UPSTREAM.md',
		base: 'workspace' as const,
	},
]

export default defineConfig({
	pack: {
		entry: {
			cli: './src/cli.ts',
			doctor: './src/doctor.ts',
			'pncat-config': './src/workspace/pncat-config.ts',
		},
		// This CLI intentionally ships as a mostly bundled artifact, but consumes
		// @pluxel/rolldown as a published toolchain package instead of vendoring it.
		deps: {
			neverBundle: [
				'@pluxel/agent-sdk',
				'@pluxel/agent-sdk/*',
				'@pluxel/commands/*',
				'@pluxel/core',
				'@pluxel/core/*',
				'@pluxel/rolldown',
				'@pluxel/rolldown/*',
				'rolldown',
				'rolldown/*',
			],
			// pncat owns catalog mutation and ships inside both Git and npm CLIs.
			// Its transitive implementation is bundled; optional Pluxel owners stay external.
			alwaysBundle: ['semver', /^@pluxel-internal\/pncat(?:\/|$)/],
			onlyBundle: false,
		},
		dts: {
			entry: ['src/doctor.ts', 'src/workspace/pncat-config.ts'],
			// The native generator overrides rootDir with the config directory; bundled pncat is a sibling.
			tsconfig: '../../tsconfig.cli-build.json',
		},
		env: {
			BUILD: 'true',
			DEV: 'false',
			NODE_ENV: 'production',
		},
		copy: [
			{
				from: ['templates/**/*', 'templates/**/.gitignore.tpl', '!templates/**/node_modules/**'],
				to: 'dist/templates',
				flatten: false,
			},
		],
		hooks: {
			async 'build:done'() {
				const { syncTemplateCatalog } = await import('./scripts/sync-template-catalog.mjs')
				await syncTemplateCatalog(resolve(import.meta.dirname, 'dist/templates/plugin'))
			},
		},
		plugins: [],
		format: ['esm'],
		clean: true,
		sourcemap: true,
		minify: true,
		treeshake: true,
		inputOptions: {
			// jiti supplies a static Babel entry specifically for bundled config loaders.
			resolve: { alias: { jiti$: 'jiti/static' } },
			transform: {
				assumptions: {
					setPublicClassFields: true,
				},
				typescript: {
					removeClassFieldsWithoutInitializer: true,
				},
			},
		},
	},
	run: {
		tasks: repositoryTasks({
			'compile-code': {
				command: 'vp pack',
				dependsOn: ['@pluxel/agent-sdk#compile', '@pluxel/commands#compile'],
				cache: {
					input: [...codeInput, '!bin/**', '!dist/**'],
					output: ['dist/**', '!dist/resources/**', '!dist/source-fingerprint'],
				},
			},
			compile: {
				command: 'node scripts/copy-development-resources.mjs',
				dependsOn: ['compile-code'],
				cache: {
					input: [
						...resourceInput,
						'!bin/pluxel.mjs',
						'!bin/source-pnpmfile.cjs',
						'!dist/resources/**',
						'!dist/source-fingerprint',
					],
					output: ['dist/resources/**', 'dist/source-fingerprint'],
				},
			},
			'check-tests': {
				command: 'vp test run',
				dependsOn: [
					{
						task: 'compile',
						from: ['dependencies', 'devDependencies', 'peerDependencies'],
					},
					'compile',
				],
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
