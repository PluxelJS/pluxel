import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

export default defineConfig({
	pack: {
		exports: { devExports: '@pluxel/source' },
		entry: {
			'config-yaml': './src/config-yaml.ts',
			'internal/deployment-file': './src/deployment-file.ts',
			'internal/validate-deployment': './src/validate-deployment.ts',
			'internal/agent/host': './src/agent-host.ts',
			'internal/agent/protocol': './src/agent/protocol.ts',
			'internal/agent/runtime': './src/agent-runtime.ts',
			'internal/agent/socket': './src/agent/socket.ts',
			'internal/agent/transport': './src/agent/transport.ts',
			'internal/agent/node': './src/agent/node.ts',
			application: './src/application.ts',
			bindings: './src/bindings.ts',
			embedded: './src/embedded.ts',
			cloudflare: './src/cloudflare.ts',
			environment: './src/environment.ts',
			'script-control': './src/script-control.ts',
			sources: './src/sources.ts',
			index: './src/index.ts',
			internal: './src/internal.ts',
			'internal/protocol': './src/protocol.ts',
			'internal/control-manifest': './src/control-manifest.ts',
			'internal/shared-runtime': './src/shared-runtime.ts',
		},
		format: ['esm'],
		// Keep the shared chunks portable. The Node entries import their builtins explicitly.
		platform: 'neutral',
		fixedExtension: true,
		deps: { neverBundle: [/^node:/] },
		dts: {
			tsconfig: './tsconfig.build.json',
		},
		clean: true,
		treeshake: true,
	},
	run: {
		tasks: repositoryTasks({
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/core#compile'],
				cache: {
					input: ['!dist/**', '!tests/**'],
					output: ['dist/**'],
				},
			},
			'check-types':
				'tsrs --noEmit --pretty false && tsrs --project tsconfig.control.json --pretty false',
			'check-tests-unit': 'vp test run --project unit',
			'check-tests-integration': 'vp test run --project integration',
			'check-tests-browser': {
				command: 'vp test run --project browser',
				cache: {
					env: ['PLAYWRIGHT_WS_ENDPOINT', 'PLAYWRIGHT_BROWSERS_PATH', 'XDG_CACHE_HOME'],
				},
			},
			'check-tests-node': {
				command: [],
				dependsOn: ['check-tests-unit', 'check-tests-integration'],
				cache: false,
			},
			'check-tests': {
				command: [],
				dependsOn: ['check-tests-node', 'check-tests-browser'],
				cache: false,
			},
		}),
	},
})
