import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineConfig } from 'vite-plus'
import { repositoryTasks } from '../../scripts/vite-tasks'

const transformOptions = {
	assumptions: {
		setPublicClassFields: true,
	},
	typescript: {
		removeClassFieldsWithoutInitializer: true,
	},
}

function resolveBundledSources() {
	const require = createRequire(import.meta.url)
	const zenfsRequire = createRequire(require.resolve('@zenfs/core'))
	const bufferRequire = createRequire(require.resolve('buffer/'))
	// The patched filesystem implementation and its notices travel with the Core artifact.
	return [
		['@zenfs/core', dirname(dirname(require.resolve('@zenfs/core'))), ['LICENSE.md', 'COPYING.md']],
		['@zenfs/dom', dirname(dirname(require.resolve('@zenfs/dom'))), ['LICENSE.md', 'COPYING.md']],
		[
			'@zenfs/streams',
			dirname(dirname(zenfsRequire.resolve('@zenfs/streams'))),
			['LICENSE.md', 'COPYING.md'],
		],
		['kerium', dirname(dirname(require.resolve('kerium'))), ['README.md']],
		['utilium', dirname(dirname(zenfsRequire.resolve('utilium'))), ['LICENSE.md']],
		['memium', dirname(dirname(zenfsRequire.resolve('memium'))), ['LICENSE.md']],
		['eventemitter3', dirname(zenfsRequire.resolve('eventemitter3')), ['LICENSE']],
		['buffer', dirname(require.resolve('buffer/')), ['LICENSE']],
		['base64-js', dirname(bufferRequire.resolve('base64-js')), ['LICENSE']],
		['ieee754', dirname(bufferRequire.resolve('ieee754')), ['LICENSE']],
		['@noble/hashes', dirname(require.resolve('@noble/hashes/sha2.js')), ['LICENSE']],
	] as const
}

export default defineConfig({
	pack: {
		deps: {
			onlyBundle: [
				'option-t',
				/^@zenfs\//,
				/^(?:@noble\/hashes|kerium|utilium|memium|eventemitter3|buffer|base64-js|ieee754)(?:\/|$)/,
			],
			alwaysBundle: [
				'@pluxel/context',
				'@pluxel/context/*',
				'eventure',
				/^@zenfs\//,
				/^(?:@noble\/hashes|kerium|utilium|memium|eventemitter3|buffer|base64-js|ieee754)(?:\/|$)/,
			],
			// Public filesystem signatures retain the platform's Node-compatible Buffer types.
			dts: { neverBundle: ['buffer'] },
		},
		exports: {
			devExports: '@pluxel/source',
			customExports(exports) {
				// Node can require this synchronous ESM entry. Both carriers share one error class.
				const entry = exports['./better-result']
				exports['./better-result'] = { ...entry, require: entry.import }
				return exports
			},
		},
		entry: {
			logging: 'src/logging.ts',
			'logging/internal': 'src/logging/internal.ts',
			'logging/pretty': 'src/logging/pretty.ts',
			federation: 'src/federation.ts',
			internal: 'src/internal.ts',
			'internal/plugin-address-evidence': 'src/internal/plugin-address-evidence.ts',
			'internal/config-values': 'src/internal/config-values.ts',
			'internal/control-manifest': 'src/internal/control-manifest.ts',
			'internal/control-reference': 'src/internal/control-reference.ts',
			'internal/test': 'src/internal-test.ts',
			'internal/zenfs': 'src/internal/zenfs.ts',
			index: 'src/index.ts',
			host: 'src/host.ts',
			invocation: 'src/invocation.ts',
			services: 'src/services/index.ts',
			'plugin-targets': 'src/plugin-targets.ts',
			'better-result': 'src/better-result.ts',
			store: 'src/store.ts',
			toolchain: 'src/toolchain.ts',
			vault: 'src/vault.ts',
			fs: 'src/fs.ts',
			'fs/browser': 'src/fs/browser.ts',
		},
		plugins: [
			{
				name: 'pluxel:preserve-fs-node-reference',
				generateBundle: {
					order: 'post',
					handler(_options, bundle) {
						// Oxc isolatedDeclarations strips `/// <reference types="node" preserve="true" />`
						// from `src/fs.ts`; preserve it on emitted `fs` declarations so consumers using
						// `"types": []` with `@types/node` installed still resolve ZenFS `node:*` imports.
						for (const [fileName, output] of Object.entries(bundle)) {
							if (fileName !== 'fs.d.mts' && fileName !== 'fs.d.cts') continue
							if (output.type === 'chunk') {
								if (!output.code.startsWith('/// <reference types="node"')) {
									output.code = `/// <reference types="node" />\n${output.code}`
								}
							} else if (
								typeof output.source === 'string' &&
								!output.source.startsWith('/// <reference types="node"')
							) {
								output.source = `/// <reference types="node" />\n${output.source}`
							}
						}
					},
				},
			},
		],
		dts: {
			tsconfig: './tsconfig.build.json',
		},
		format: ['esm', 'cjs'],
		copy: ({ outDir }) => [
			{ from: 'third-party/README.md', to: join(outDir, 'third-party') },
			{
				from: [
					'../../patches/@zenfs__core@2.8.3.patch',
					'../../patches/@zenfs__dom@1.2.14.patch',
					'../../patches/@zenfs__streams@1.0.2.patch',
				],
				to: join(outDir, 'third-party/patches'),
			},
			...resolveBundledSources().map(([name, root, notices]) => ({
				from: ['package.json', ...notices].map((file) => join(root, file)),
				to: join(outDir, 'third-party', name),
			})),
		],
		sourcemap: true,
		clean: true,
		minify: true,
		treeshake: true,
		inputOptions(options) {
			const require = createRequire(import.meta.url)
			// Keep direct Core builds independent of a pre-existing @pluxel/context dist directory.
			options.resolve = {
				...options.resolve,
				alias: {
					...options.resolve?.alias,
					buffer: require.resolve('buffer/'),
				},
				conditionNames: ['@pluxel/source', 'import', 'node', 'default'],
			}
			options.transform = {
				...options.transform,
				...transformOptions,
			}
		},
	},
	run: {
		tasks: repositoryTasks({
			'check-tests': 'vp test run',
			'check-zenfs-browser': { command: 'node tests/storage/zenfs.browser.mjs', cache: false },
			compile: {
				command: 'vp pack',
				dependsOn: ['@pluxel/context#compile', 'eventure#compile'],
				cache: {
					input: ['!dist/**', '!tests/**'],
					output: ['dist/**'],
				},
			},
			'check-types': 'tsc --noEmit --pretty false',
		}),
	},
})
