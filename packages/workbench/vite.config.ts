import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'
import { lazyPackPlugins } from '../rolldown/src/config/index'

export default defineConfig({
	pack: {
		plugins: [
			lazyPackPlugins(async () => {
				const { createServiceBuildPlugin } = await import('../rolldown/src/service-build')
				return createServiceBuildPlugin({ root: import.meta.dirname })
			}),
		],
		exports: {
			devExports: '@pluxel/source',
			customExports(exports) {
				exports['./control'] = {
					types: './dist/control/index.d.mts',
					import: './dist/control/index.mjs',
					default: './dist/control/index.mjs',
				}
				return exports
			},
		},
		copy: ['public'],
		entry: {
			test: 'src/test.ts',
			'internal/test': 'src/internal-test.ts',
			shell: 'src/shell.ts',
			index: 'src/index.ts',
			service: 'src/service.ts',
			server: 'src/server.ts',
			internal: 'src/internal.ts',
			client: 'src/workbench/client.ts',
			react: 'src/workbench/react.tsx',
			mantine: 'src/mantine/index.ts',
			federation: 'src/workbench/federation.ts',
			'internal/transport': 'src/workbench/shared-transport.ts',
			'internal/react': 'src/workbench/react-internal.tsx',
			vite: 'src/vite.ts',
		},
		deps: {
			neverBundle: [
				'@pluxel/core',
				'@pluxel/core/*',
				'@pluxel/host',
				'@pluxel/services/management',
				'@pluxel/services/management/*',
				'@pluxel/services/*',
				'@pluxel/host-vite',
				'@pluxel/host-vite/*',
				'@pluxel/rolldown',
				'@pluxel/rolldown/*',
				'vite',
				'vite/*',
				'capnweb',
				'react',
				'react-dom',
			],
		},
		dts: { tsconfig: './tsconfig.build.json' },
		format: ['esm'],
		clean: true,
		sourcemap: true,
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack && node scripts/verify-shell.mjs',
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
