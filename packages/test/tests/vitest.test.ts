import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { createVitest, type Vitest } from 'vitest/node'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { definePluxelVitestConfig, type PluxelVitestToolchainConfig } from '@pluxel/test/vitest'

it('keeps external CommonJS resolution native in a worker running the Pluxel preset', async () => {
	await using fixture = await createDiskFixture({
		node_modules: {
			'dual-format': {
				'package.json': JSON.stringify({
					name: 'dual-format',
					exports: { '.': { import: './import.mjs', require: './require.cjs' } },
				}),
				'import.mjs': "export default class Pool { mode = 'import' }",
				'require.cjs': "module.exports = class Pool { mode = 'require' }",
			},
		},
	})
	const require = createRequire(fixture.getPath('consumer.cjs'))
	const Pool = require('dual-format')
	class BoundPool extends Pool {}
	expect(new BoundPool().mode).toBe('require')
})

it('scales default Vitest workers proportionally while honoring explicit overrides', () => {
	const previous = process.env.PLUXEL_TEST_MAX_WORKERS
	try {
		delete process.env.PLUXEL_TEST_MAX_WORKERS
		const defaults = definePluxelVitestConfig()
		expect(defaults.test?.maxWorkers).toBeGreaterThan(0)
		expect(defaults.test?.maxWorkers).toBeLessThanOrEqual(3)

		process.env.PLUXEL_TEST_MAX_WORKERS = '5'
		expect(definePluxelVitestConfig().test?.maxWorkers).toBe(5)

		expect(definePluxelVitestConfig({ test: { maxWorkers: 1 } }).test?.maxWorkers).toBe(1)

		expect(defaults.cacheDir).toBeDefined()
		expect(defaults.cacheDir?.startsWith(process.cwd())).toBe(false)
		expect(definePluxelVitestConfig({ cacheDir: '/custom/cache' }).cacheDir).toBe('/custom/cache')
	} finally {
		if (previous === undefined) delete process.env.PLUXEL_TEST_MAX_WORKERS
		else process.env.PLUXEL_TEST_MAX_WORKERS = previous
	}
})

it('rejects conflicting resolve conditions fail-fast while preserving compatible resolve options', () => {
	const defaults = definePluxelVitestConfig()
	expect(() => definePluxelVitestConfig({ resolve: { conditions: ['browser'] } })).toThrow(
		/Conflicting resolve\.conditions/,
	)
	expect(() => definePluxelVitestConfig({ resolve: { externalConditions: ['browser'] } })).toThrow(
		/Conflicting resolve\.externalConditions/,
	)
	expect(() => definePluxelVitestConfig({ ssr: { resolve: { conditions: ['browser'] } } })).toThrow(
		/Conflicting ssr\.resolve\.conditions/,
	)
	expect(() =>
		definePluxelVitestConfig({ ssr: { resolve: { externalConditions: ['browser'] } } }),
	).toThrow(/Conflicting ssr\.resolve\.externalConditions/)

	const merged = definePluxelVitestConfig({
		resolve: {
			alias: { '@custom': '/virtual/custom' },
			conditions: defaults.resolve?.conditions,
			externalConditions: defaults.resolve?.externalConditions,
		},
		ssr: {
			resolve: {
				conditions: defaults.ssr?.resolve?.conditions,
				externalConditions: defaults.ssr?.resolve?.externalConditions,
			},
		},
	})
	expect(merged.resolve?.alias).toEqual({ '@custom': '/virtual/custom' })
	expect(merged.resolve?.conditions).toEqual(defaults.resolve?.conditions)
})

async function withSourceGraph(
	lint: PluxelVitestToolchainConfig['lint'],
	run: (vitest: Vitest) => Promise<void>,
): Promise<void> {
	await using fixture = await createDiskFixture({
		src: {
			'rendered.ts': 'logger.error(`failed ${error}`)',
			'aliased.ts': "logger.warn('failed', { reason: error })",
			'logtape.ts': "import { getLogger } from '@logtape/logtape'; export { getLogger }",
			'plugin.ts':
				"import { BasePlugin } from '@pluxel/core'; export class Missing extends BasePlugin {}",
		},
	})
	const vitest = await createVitest(
		{ root: fixture.path, watch: false },
		definePluxelVitestConfig({ logLevel: 'silent', pluxel: { lint } }),
	)
	try {
		await run(vitest)
	} finally {
		await vitest.close()
	}
}

it('checks all logging rules in the Vitest source graph by default', async () => {
	await withSourceGraph(undefined, async ({ vite }) => {
		const { ssr } = vite.environments
		await expect(ssr.transformRequest('/src/rendered.ts')).rejects.toThrow(
			'[pluxel/log-no-rendered-error]',
		)
		await expect(ssr.transformRequest('/src/aliased.ts')).rejects.toThrow(
			'[pluxel/log-canonical-error-prop]',
		)
		await expect(ssr.transformRequest('/src/logtape.ts')).rejects.toThrow(
			'[pluxel/no-direct-logtape-get-logger]',
		)
	})
})

it('keeps correctness rules in the Vitest source graph when logging is disabled', async () => {
	await withSourceGraph({ logging: false }, async ({ vite }) => {
		const { ssr } = vite.environments
		await expect(ssr.transformRequest('/src/rendered.ts')).resolves.toMatchObject({
			code: expect.stringContaining('logger.error'),
		})
		await expect(ssr.transformRequest('/src/plugin.ts')).rejects.toThrow(
			'[pluxel/plugin-base-class-requires-plugin-registration]',
		)
	})
})

it('forwards target and database options from the pluxel namespace into pluxelVite', async () => {
	await using fixture = await createDiskFixture({
		node_modules: {
			'node-only-lib': {
				'package.json': JSON.stringify({
					name: 'node-only-lib',
					type: 'module',
					exports: './index.mjs',
					pluxel: { targets: ['node'] },
				}),
				'index.mjs': 'export const ok = true\n',
			},
		},
		src: {
			'entry.ts': "import { ok } from 'node-only-lib'\nexport { ok }\n",
		},
	})
	const vitest = await createVitest(
		{ root: fixture.path, watch: false },
		definePluxelVitestConfig({
			logLevel: 'silent',
			pluxel: { target: 'cloudflare', database: false },
		}),
	)
	try {
		await expect(vitest.vite.environments.ssr.transformRequest('/src/entry.ts')).rejects.toThrow(
			/\[pluxel:targets\] cloudflare: node-only-lib/,
		)
	} finally {
		await vitest.close()
	}
})
