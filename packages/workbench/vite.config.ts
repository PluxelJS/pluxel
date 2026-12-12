import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'node ../../scripts/pack.mjs && node scripts/verify-shell.mjs',
				dependsOn: ['compile-web', { task: 'compile', from: ['dependencies', 'peerDependencies'] }],
				cache: {
					output: ['dist/**'],
				},
			},
			'prepare-i18n': {
				command: 'node scripts/prepare-i18n.mjs',
				dependsOn: ['@pluxel/rolldown#compile'],
				cache: { output: ['.pluxel/i18n/**'] },
			},
			'check-types': {
				command:
					'tsc --noEmit --pretty false && tsc --noEmit --pretty false -p shell/tsconfig.json',
				dependsOn: [
					'prepare-i18n',
					{ task: 'compile', from: ['dependencies', 'devDependencies', 'peerDependencies'] },
				],
			},
			'check-tests': 'vp test run',
			'check-native': {
				command: 'node ../../scripts/check-worksplit-native.mjs .',
				dependsOn: ['@worksplit/react#compile'],
				cache: {
					output: [],
					input: [
						{ auto: false },
						'package.json',
						{ pattern: 'scripts/check-worksplit-native.mjs', base: 'workspace' },
						{
							pattern: 'vendor/split-like-vscode/packages/react/native-dependencies/**',
							base: 'workspace',
						},
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
						{ pattern: 'patches/**', base: 'workspace' },
						{ pattern: 'vendor/split-like-vscode/patches/**', base: 'workspace' },
					],
				},
			},
			'compile-web': {
				command: 'vp build --config vite.shell.config.ts',
				dependsOn: [
					'check-native',
					'prepare-i18n',
					'@pluxel/services#compile',
					'@pluxel/rolldown#compile',
					'@worksplit/react#compile',
					'valibot-form#compile',
				],
				cache: {
					output: ['public/**'],
					input: [
						{ auto: false },
						'shell/**',
						'!shell/tests/**',
						'src/**',
						'messages/**',
						'project.inlang/**',
						'.pluxel/i18n/**',
						'vite.shell.config.ts',
						'package.json',
						'tsconfig.json',
						{
							pattern: 'packages/{core,host,services,rolldown,valibot-form}/dist/**',
							base: 'workspace',
						},
						{
							pattern: 'packages/{core,host,services,rolldown,valibot-form}/src/**',
							base: 'workspace',
						},
						{
							pattern: 'vendor/split-like-vscode/packages/{react,split-view}/dist/**',
							base: 'workspace',
						},
						{ pattern: 'pnpm-lock.yaml', base: 'workspace' },
					],
					env: ['PLUXEL_WORKBENCH_SOURCEMAP'],
				},
			},
		}),
	},
})
