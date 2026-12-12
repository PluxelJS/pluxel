import packConfig from './tsdown.config'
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
	pack: packConfig,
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
