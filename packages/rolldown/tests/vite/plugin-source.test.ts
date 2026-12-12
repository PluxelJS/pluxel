import { writeFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { createFixture } from 'fs-fixture'
import { build, createServer, resolveConfig } from 'vite'
import { expect, it } from 'vitest'
import { pluxelVite } from '../../src/vite/pluxel.ts'

const fixtureCore = {
	'package.json': JSON.stringify({
		name: '@pluxel/core',
		type: 'module',
		exports: { '.': './index.mjs', './toolchain': './toolchain.mjs' },
	}),
	'index.mjs': `
		export class BasePlugin {}
		export const Plugin = () => (_plugin, context) => {
			if (context !== undefined) throw new Error('Expected a legacy decorator')
		}
	`,
	'toolchain.mjs': `
		export const __setPluginDefinition = (_, facts) => { globalThis.fixtureDefinition = facts }
	`,
}

it('ignores generated files while preserving an explicitly disabled watcher', async () => {
	const watch = await resolveConfig({ configFile: false, plugins: [pluxelVite()] }, 'serve')
	expect(watch.server.watch).toMatchObject({ ignored: ['**/.pluxel/**'] })
	const off = await resolveConfig(
		{ configFile: false, plugins: [pluxelVite()], server: { watch: null } },
		'serve',
	)
	expect(off.server.watch).toBeNull()
})

it('validates the environment list against Vite config', async () => {
	expect(() => pluxelVite({ environments: [] })).toThrow('at least one Vite environment')
	await expect(
		resolveConfig(
			{ configFile: false, plugins: [pluxelVite({ environments: ['missing'] })] },
			'serve',
		),
	).rejects.toThrow(/Unknown Vite environments missing.*client.*ssr/)
})

it('checks all logging rules in the Vite graph by default', async () => {
	await using fixture = await createFixture({
		'rendered.ts': 'logger.error(`failed ${error}`)',
		'aliased.ts': "logger.error('failed', { reason: error })",
		'logtape.ts': "import { getLogger } from '@logtape/logtape'",
	})
	const server = await createServer({
		root: fixture.path,
		configFile: false,
		logLevel: 'silent',
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, watch: null },
		plugins: [pluxelVite()],
	})
	try {
		const { client } = server.environments
		await expect(client.transformRequest('/rendered.ts')).rejects.toThrow(
			'[pluxel/log-no-rendered-error]',
		)
		await expect(client.transformRequest('/aliased.ts')).rejects.toThrow(
			'[pluxel/log-canonical-error-prop]',
		)
		await expect(client.transformRequest('/logtape.ts')).rejects.toThrow(
			'[pluxel/no-direct-logtape-get-logger]',
		)
	} finally {
		await server.close()
	}
})

it.each(['manifest', 'options'] as const)(
	'applies logging settings from the %s',
	async (source) => {
		await using fixture = await createFixture({
			'package.json': JSON.stringify({
				type: 'module',
				pluxel: { lint: { logging: source !== 'manifest' } },
			}),
			web: {
				'logging.ts': "logger.error('failed', { reason: error })",
				'plugin.ts':
					"import { BasePlugin } from '@pluxel/core'; class Missing extends BasePlugin {}",
			},
		})
		const server = await createServer({
			root: fixture.getPath('web'),
			configFile: false,
			logLevel: 'silent',
			optimizeDeps: { noDiscovery: true },
			server: { middlewareMode: true, watch: null },
			plugins: [pluxelVite(source === 'options' ? { lint: { logging: false } } : {})],
		})
		try {
			const { client } = server.environments
			await expect(client.transformRequest('/logging.ts')).resolves.toMatchObject({
				code: expect.stringContaining('reason: error'),
			})
			await expect(client.transformRequest('/plugin.ts')).rejects.toThrow(
				'[pluxel/plugin-base-class-requires-plugin-registration]',
			)
		} finally {
			await server.close()
		}
	},
)

it('rejects invalid lint settings in Vite options and package manifests', async () => {
	// @ts-expect-error Correctness is mandatory.
	expect(() => pluxelVite({ lint: { correctness: false } })).toThrow(/lint\.correctness.*mandatory/)
	// @ts-expect-error Only lint groups can be configured.
	expect(() => pluxelVite({ lint: { custom: false } })).toThrow(/unknown lint group "custom"/)
	await using fixture = await createFixture({
		'package.json': JSON.stringify({ pluxel: { lint: { logging: 'off' } } }),
	})
	await expect(
		resolveConfig({ root: fixture.path, configFile: false, plugins: [pluxelVite()] }, 'serve'),
	).rejects.toThrow(/pluxel\.lint\.logging must be a boolean/)
})

it('checks only the selected dev graph and maps a diagnostic to author source', async () => {
	await using fixture = await createFixture({
		'entry.ts': [
			"import { BasePlugin } from '@pluxel/core'",
			'// #if VITE_ALLOW_DECLARATION',
			'export class Missing extends BasePlugin {}',
			'// #endif',
		].join('\n'),
		'.env.probe': 'VITE_ALLOW_DECLARATION=true\n',
		node_modules: { '@pluxel': { core: fixtureCore } },
	})
	const server = await createServer({
		root: fixture.path,
		configFile: false,
		mode: 'probe',
		logLevel: 'silent',
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, watch: null },
		plugins: [pluxelVite({ environments: ['client'] })],
	})
	try {
		// A deliberate violation is kept in the transform by the environment-aware preprocessor.
		await expect(server.environments.client.transformRequest('/entry.ts')).rejects.toMatchObject({
			message: expect.stringContaining('[pluxel/plugin-base-class-requires-plugin-registration]'),
			loc: expect.objectContaining({ line: 3 }),
		})
		await expect(server.environments.ssr.transformRequest('/entry.ts')).resolves.toMatchObject({
			code: expect.stringContaining('class Missing'),
		})
	} finally {
		await server.close()
	}
})

it('honors Vite resolver conditions and supports aliases for browser builtins', async () => {
	await using fixture = await createFixture({
		'entry.js': "export { value } from 'conditional-package'; export { portable } from 'node:path'",
		'browser-path.js': "export const portable = 'browser-alias'",
		node_modules: {
			'conditional-package': {
				'package.json': JSON.stringify({
					name: 'conditional-package',
					type: 'module',
					exports: { workerd: './worker.js', default: './browser.js' },
				}),
				'worker.js': "export const value = 'native-workerd'",
				'browser.js': "export const value = 'browser-default'",
			},
		},
	})
	const output = await build({
		root: fixture.path,
		configFile: false,
		logLevel: 'silent',
		plugins: [pluxelVite()],
		resolve: {
			conditions: ['workerd'],
			alias: { 'node:path': fixture.getPath('browser-path.js') },
		},
		build: {
			write: false,
			minify: false,
			lib: { entry: 'entry.js', formats: ['es'] },
		},
	})
	const bundle = Array.isArray(output) ? output[0] : output
	if (!bundle || !('output' in bundle)) throw new Error('Expected a Vite build result')
	const entry = bundle.output.filter((item) => item.type === 'chunk').find((item) => item.isEntry)
	expect(entry?.code).toContain('native-workerd')
	expect(entry?.code).toContain('browser-alias')
})

it('scopes browser Node import exclusions to the configured files', async () => {
	await using fixture = await createFixture({
		'index.html': '<script type="module" src="./entry.js"></script>',
		'entry.js': 'import { platform } from "./portable.js"; console.log(platform())',
		'portable.js': 'export const platform = (server) => server ? import("node:os") : "web"',
	})
	const inline = {
		root: fixture.path,
		configFile: false as const,
		logLevel: 'silent' as const,
		build: { write: false },
	}
	await expect(build({ ...inline, plugins: [pluxelVite()] })).rejects.toThrow(
		/Node-only import.*node:os.*portable.js/,
	)
	const plugins = [pluxelVite({ exclude: '**/portable.js' })]
	await expect(build({ ...inline, plugins })).resolves.toBeDefined()
	await writeFile(fixture.getPath('entry.js'), 'import("node:path").then(console.log)')
	await expect(build({ ...inline, plugins })).rejects.toThrow(
		/Node-only import.*node:path.*entry.js/,
	)
})

it('applies Plugin identities from a manifest resolved relative to the Vite project', async () => {
	await using fixture = await createFixture({
		'author/package.json': JSON.stringify({
			name: 'fixture-author',
			type: 'module',
			exports: { '.': './plugin.ts' },
		}),
		'author/plugin.ts': `
			import { BasePlugin, Plugin } from '@pluxel/core'
			@Plugin() export class Owner extends BasePlugin {}
		`,
		node_modules: { '@pluxel': { core: fixtureCore } },
	})
	const server = await createServer({
		root: fixture.path,
		configFile: false,
		logLevel: 'silent',
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, watch: null },
		environments: { edge: { consumer: 'server' } },
		plugins: [
			pluxelVite({ packageJsonPath: './author/package.json', environments: ['client', 'edge'] }),
		],
	})
	try {
		for (const environment of [server.environments.client, server.environments.edge]) {
			const module = await environment.transformRequest('/author/plugin.ts')
			expect(module?.code).toContain('package-root')
			expect(module?.code).toContain('fixture-author')
		}
	} finally {
		await server.close()
	}
})

it('checks a Dedicated Worker in its own registration and preserves its target diagnostics', async () => {
	await using fixture = await createFixture({
		'index.html': '<script type="module" src="./main.ts"></script>',
		'main.ts': "new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })",
		'worker.ts':
			"import { BasePlugin } from '@pluxel/core'; export class Missing extends BasePlugin {}",
		node_modules: {
			'@pluxel': { core: fixtureCore },
			'node-only': {
				'package.json': JSON.stringify({
					name: 'node-only',
					type: 'module',
					exports: './index.mjs',
					pluxel: { targets: ['node'] },
				}),
				'index.mjs': 'export const marker = "node"',
			},
		},
	})
	const inline = {
		root: fixture.path,
		configFile: false as const,
		logLevel: 'silent' as const,
		build: { write: false, minify: false },
	}
	await expect(build({ ...inline, plugins: [pluxelVite()] })).resolves.toBeDefined()

	const worker = { format: 'es' as const, plugins: () => [pluxelVite({ target: 'embedded' })] }

	await writeFile(
		fixture.getPath('worker.ts'),
		"import { marker } from 'node-only'; console.log(marker)",
	)
	await expect(build({ ...inline, worker })).rejects.toThrow(
		/\[pluxel:targets\] embedded: node-only.*\n.*worker\.ts → /,
	)

	await writeFile(
		fixture.getPath('worker.ts'),
		`import { BasePlugin, Plugin } from '@pluxel/core'
@Plugin() export class Embedded extends BasePlugin {}`,
	)
	const output = await build({ ...inline, worker })
	const bundle = Array.isArray(output) ? output[0] : output
	if (!bundle || !('output' in bundle)) throw new Error('Expected a Vite build result')
	const result = bundle.output
		.filter((item) => item.type === 'asset')
		.find((item) => /worker-.*\.js$/.test(item.fileName))
	expect(result?.source).toBeTypeOf('string')
	const sandbox: { fixtureDefinition?: unknown } = {}
	runInNewContext(String(result?.source), sandbox)
	expect(sandbox.fixtureDefinition).toMatchObject({ definition: { exportName: 'Embedded' } })

	await writeFile(
		fixture.getPath('worker.ts'),
		"import { BasePlugin } from '@pluxel/core'; export class Missing extends BasePlugin {}",
	)
	await expect(build({ ...inline, worker })).rejects.toThrow(
		'[pluxel/plugin-base-class-requires-plugin-registration]',
	)
})

it('rechecks a failed external graph and observes manifest updates in dev', async () => {
	await using fixture = await createFixture({
		'entry.ts': "export { value } from 'wrapper'",
		node_modules: {
			wrapper: {
				'package.json': JSON.stringify({
					name: 'wrapper',
					type: 'module',
					exports: './index.mjs',
				}),
				'index.mjs': "export { value } from 'target-library'",
			},
			'target-library': {
				'package.json': JSON.stringify({
					name: 'target-library',
					type: 'module',
					exports: './index.mjs',
					pluxel: { targets: ['node'] },
				}),
				'index.mjs': 'export const value = 1',
			},
		},
	})
	const server = await createServer({
		root: fixture.path,
		configFile: false,
		logLevel: 'silent',
		server: { middlewareMode: true, watch: null },
		plugins: [
			pluxelVite({ environments: ['ssr'], target: 'cloudflare' }),
			{
				name: 'test:external-wrapper',
				enforce: 'pre',
				resolveId(source) {
					return source === 'wrapper' ? { id: source, external: true } : null
				},
			},
		],
	})
	try {
		const { pluginContainer } = server.environments.ssr
		const resolve = () => pluginContainer.resolveId('wrapper', fixture.getPath('entry.ts'))
		await expect(resolve()).rejects.toThrow(/\[pluxel:targets\] cloudflare: target-library/)
		await expect(resolve()).rejects.toThrow(/\[pluxel:targets\] cloudflare: target-library/)
		const manifest = fixture.getPath('node_modules/target-library/package.json')
		expect(pluginContainer.watchFiles.has(manifest)).toBe(true)
		await writeFile(
			manifest,
			JSON.stringify({
				name: 'target-library',
				type: 'module',
				exports: './index.mjs',
				pluxel: { targets: ['cloudflare'] },
			}),
		)
		await pluginContainer.watchChange(manifest, { event: 'update' })
		await expect(resolve()).resolves.toMatchObject({ external: true })
	} finally {
		await server.close()
	}
})

it('inherits tsconfig emitDecoratorMetadata and honors explicit oxc.decorator overrides while keeping legacy decorators', async () => {
	const fixture = await createFixture({
		'tsconfig.json': JSON.stringify({
			compilerOptions: {
				target: 'ES2023',
				module: 'ESNext',
				experimentalDecorators: true,
				emitDecoratorMetadata: true,
			},
		}),
		'decorated.ts': `
function Mark(): ClassDecorator { return () => {} }
class Dep {}
@Mark()
export class Subject {
	constructor(public dep: Dep) {}
}
`,
	})
	try {
		const inherited = await createServer({
			root: fixture.path,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, watch: null },
			plugins: [pluxelVite({ environments: ['ssr'] })],
		})
		try {
			const result = await inherited.environments.ssr.transformRequest('/decorated.ts')
			expect(result?.code).toContain('design:paramtypes')
		} finally {
			await inherited.close()
		}

		const disabled = await createServer({
			root: fixture.path,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, watch: null },
			oxc: { decorator: { emitDecoratorMetadata: false } },
			plugins: [pluxelVite({ environments: ['ssr'] })],
		})
		try {
			const result = await disabled.environments.ssr.transformRequest('/decorated.ts')
			expect(result?.code).not.toContain('design:paramtypes')
		} finally {
			await disabled.close()
		}
	} finally {
		await fixture.rm()
	}
})
