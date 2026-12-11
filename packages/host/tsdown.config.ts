import { defineConfig } from 'vite-plus/pack'

export default defineConfig({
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
})
