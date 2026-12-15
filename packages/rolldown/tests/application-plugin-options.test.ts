import { describe, expect, it } from 'vitest'
import type { UserConfig } from 'vite-plus/pack'
import { pluxelApplication } from '@pluxel/rolldown'
import { parseSource } from '../src/compiler/ast'
import { lintSource } from '../src/lint/checker'
import { resolveLintGroups } from '../src/lint/rule-set'

describe('tsdown application plugin options and lint configuration', () => {
	it('preserves ordinary plugin order and native output preferences while installing the freezer once', async () => {
		const before = { name: 'external-before' }
		const after = { name: 'external-after' }
		const plugin = pluxelApplication({ delivery: 'standalone', variant: 'headless' })
		const config: UserConfig = {
			entry: './app.ts',
			outDir: 'release',
			minify: false,
			sourcemap: 'hidden',
			clean: false,
			plugins: [before, Promise.resolve([plugin]), after],
			outputOptions: { sourcemapExcludeSources: true },
		}
		const result = (await plugin.tsdownConfig!(config, {})) as UserConfig
		expect(result).toMatchObject({
			minify: false,
			sourcemap: 'hidden',
			clean: false,
			outputOptions: { sourcemapExcludeSources: true },
		})
		expect(result.outDir).toMatch(/release$/)
		const plugins = (await config.plugins) as unknown[]
		expect(plugins[0]).toBe(before)
		expect(plugins.at(-1)).toBe(after)
		expect(plugins).not.toContain(plugin)
		const generated = plugins[1] as Array<{ name: string } | undefined>
		expect(
			generated.filter((entry) => entry?.name === 'pluxel:static-application-entry'),
		).toHaveLength(1)
	})

	it('rejects ambiguous application entries, missing delivery, and deprecated tsdown keys', async () => {
		expect(() => Reflect.apply(pluxelApplication, undefined, [{}])).toThrow(
			'delivery is required and must be standalone or modules',
		)
		expect(() =>
			Reflect.apply(pluxelApplication, undefined, [{ delivery: 'standalone', launcher: 'node' }]),
		).toThrow('unsupported launcher')
		const plugin = pluxelApplication({ delivery: 'standalone' })
		await expect(plugin.tsdownConfig!({ entry: ['one.ts', 'two.ts'] }, {})).rejects.toThrow(
			'exactly one application module',
		)
		await expect(
			plugin.tsdownConfig!({ entry: './app.ts', platform: 'browser' }, {}),
		).rejects.toThrow('node platform')
		await expect(plugin.tsdownConfig!({ entry: './app.ts', format: 'cjs' }, {})).rejects.toThrow(
			'esm format',
		)
		await expect(
			plugin.tsdownConfig!({ entry: './app.ts', external: ['foo'] } as UserConfig, {}),
		).rejects.toThrow('deprecated tsdown option `external`')
	})

	it.each(['standalone', 'modules'] as const)(
		'rejects pack.exports and pack.dts for %s application bundles',
		async (delivery) => {
			const plugin = pluxelApplication({ delivery })
			await expect(plugin.tsdownConfig!({ entry: './app.ts', exports: true }, {})).rejects.toThrow(
				'[pluxel:application] pack.exports must not be enabled; application bundles do not rewrite package.json exports',
			)
			await expect(
				plugin.tsdownConfig!({ entry: './app.ts', exports: { devExports: true } }, {}),
			).rejects.toThrow('pack.exports must not be enabled')
			await expect(plugin.tsdownConfig!({ entry: './app.ts', dts: true }, {})).rejects.toThrow(
				'[pluxel:application] pack.dts is not supported for application bundles; control declarations are emitted automatically under dist/control',
			)
			await expect(
				plugin.tsdownConfig!({ entry: './app.ts', dts: { tsconfig: './tsconfig.json' } }, {}),
			).rejects.toThrow('pack.dts is not supported')
		},
	)

	it('merges plain-object and function outputOptions without dropping standalone defaults', async () => {
		const plugin = pluxelApplication({ delivery: 'standalone', variant: 'headless' })

		const plainResult = (await plugin.tsdownConfig!(
			{
				entry: './app.ts',
				exports: false,
				dts: false,
				outputOptions: { banner: '// custom' },
			},
			{},
		)) as UserConfig
		expect(plainResult.outputOptions).toEqual({
			sourcemapExcludeSources: false,
			banner: '// custom',
		})

		const fnReturnResult = (await plugin.tsdownConfig!(
			{
				entry: './app.ts',
				outputOptions: (options) => ({ ...options, banner: '// from-fn' }),
			},
			{},
		)) as UserConfig
		expect(typeof fnReturnResult.outputOptions).toBe('function')
		const resolvedFromReturn = await (
			fnReturnResult.outputOptions as Extract<
				NonNullable<UserConfig['outputOptions']>,
				(...args: never[]) => unknown
			>
		)({ dir: 'dist' }, 'es', { cjsDts: false })
		expect(resolvedFromReturn).toEqual({
			dir: 'dist',
			sourcemapExcludeSources: false,
			banner: '// from-fn',
		})

		const fnMutateResult = (await plugin.tsdownConfig!(
			{
				entry: './app.ts',
				outputOptions: (options) => {
					options.footer = '// mutated'
				},
			},
			{},
		)) as UserConfig
		expect(typeof fnMutateResult.outputOptions).toBe('function')
		const resolvedFromMutate = await (
			fnMutateResult.outputOptions as Extract<
				NonNullable<UserConfig['outputOptions']>,
				(...args: never[]) => unknown
			>
		)({ dir: 'dist' }, 'es', { cjsDts: false })
		expect(resolvedFromMutate).toEqual({
			dir: 'dist',
			sourcemapExcludeSources: false,
			footer: '// mutated',
		})

		const fnOverrideResult = (await plugin.tsdownConfig!(
			{
				entry: './app.ts',
				outputOptions: (options) => ({ ...options, sourcemapExcludeSources: true }),
			},
			{},
		)) as UserConfig
		const resolvedOverride = await (
			fnOverrideResult.outputOptions as Extract<
				NonNullable<UserConfig['outputOptions']>,
				(...args: never[]) => unknown
			>
		)({}, 'es', { cjsDts: false })
		expect(resolvedOverride).toEqual({ sourcemapExcludeSources: true })
	})

	it('rejects a separate database driver selection at build time', () => {
		expect(() =>
			Reflect.apply(pluxelApplication, undefined, [
				{ delivery: 'standalone', managedDatabaseDrivers: [] },
			]),
		).toThrow('unsupported managedDatabaseDrivers')
	})

	it.each([{ correctness: false }, { unknown: false }])(
		'rejects invalid lint groups in the tsdown plugin options',
		(lint) => {
			expect(() =>
				Reflect.apply(pluxelApplication, undefined, [{ delivery: 'standalone', lint }]),
			).toThrow(/correctness|unknown lint group/)
		},
	)

	it('resolves manifest and explicit lint group overrides deterministically', () => {
		expect(resolveLintGroups()).toEqual({})
		expect(
			resolveLintGroups({
				manifest: { name: 'app', pluxel: { lint: { logging: false } } },
			}),
		).toEqual({ logging: false })
		expect(
			resolveLintGroups({
				manifest: { name: 'app', pluxel: { lint: { logging: false } } },
				lint: { logging: true },
			}),
		).toEqual({ logging: true })
		expect(
			resolveLintGroups({
				lint: { logging: false },
			}),
		).toEqual({ logging: false })
	})

	it.each([
		['log-no-rendered-error', 'logger.error(error.message)'],
		['log-canonical-error-prop', "logger.error('failed', { failure: error })"],
		[
			'no-direct-logtape-get-logger',
			"import { getLogger } from '@logtape/logtape'; void getLogger",
		],
	])('reports %s by default and silences it when logging lint is disabled', (rule, violation) => {
		const code = `const logger = console\nconst error = new Error('logging fixture')\n${violation}\n`
		const { program, error } = parseSource(code, 'app.ts')
		expect(error).toBeUndefined()
		const issues = lintSource(program, code, 'app.ts')
		expect(issues.map((issue) => issue.rule)).toContain(rule)
		expect(lintSource(program, code, 'app.ts', { logging: false })).toEqual([])
	})
})
