import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { pluxelApplication } from '../src/index'
import { createModulesApplicationConfig } from '../src/tsdown/modules'

it('rejects standalone-only and removed options in JavaScript modules calls', () => {
	for (const [options, message] of [
		[{ delivery: 'modules', launcher: 'node' }, 'unsupported launcher'],
		[{ delivery: 'modules', residualDependencies: [] }, 'standalone-only residualDependencies'],
		[{ delivery: 'modules', sourceFrameworks: true }, 'unsupported sourceFrameworks'],
		[{ delivery: 'modules', variant: 'dynamic' }, 'variant must be'],
		[{ delivery: 'modules', lint: 'false' }, 'lint must be'],
	] as const)
		expect(() => Reflect.apply(pluxelApplication, undefined, [options])).toThrow(message)
})

it('rejects public export collisions, reserved application entry and sources outside the package', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-exports-'))
	try {
		for (const [exports, message] of [
			[
				{ '.': './src/root.ts', './index': './src/other.ts' },
				'conflicts with output entry index.mjs',
			],
			[
				{ '.': './src/root.ts', './index': './src/root.ts' },
				'conflicts with output entry index.mjs',
			],
			[{ './app': './src/public.ts' }, './app is reserved'],
			[{ './public': './outside/../../other.ts' }, 'public source export escapes its package'],
			[{ './public': 'src/public.ts' }, 'public source export must be package-relative'],
		] as const) {
			await writeFile(
				resolve(root, 'package.json'),
				JSON.stringify({ name: '@fixture/exports', exports }),
			)
			await expect(
				createModulesApplicationConfig({
					entry: 'src/app.ts',
					cwd: root,
					variant: 'headless',
				}),
			).rejects.toThrow(message)
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('uses package source conditions and excludes declaration files and built JavaScript defaults', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-conditions-'))
	try {
		await writeFile(
			resolve(root, 'package.json'),
			JSON.stringify({
				name: '@fixture/conditions',
				exports: {
					'.': { '@pluxel/hmr': './src/root.js', default: './dist/index.mjs' },
					'./source': { '@pluxel/source': { import: './src/source.js' } },
					'./development': { development: './src/development.js' },
					'./import': { import: './src/import.ts' },
					'./default': { default: './src/default.mts' },
					'./__proto__': './src/prototype.ts',
					'./types': { '@pluxel/hmr': './src/types.d.ts', default: './src/types.d.mts' },
					'./built': { default: './dist/built.mjs' },
				},
			}),
		)
		const config = await createModulesApplicationConfig({
			entry: 'src/app.ts',
			cwd: root,
			variant: 'headless',
		})
		const { app: _app, ...publicEntries } = config.entry as Record<string, string>
		expect(publicEntries).toEqual({
			index: resolve(root, 'src/root.js'),
			source: resolve(root, 'src/source.js'),
			development: resolve(root, 'src/development.js'),
			import: resolve(root, 'src/import.ts'),
			default: resolve(root, 'src/default.mts'),
			['__proto__']: resolve(root, 'src/prototype.ts'),
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

it('rejects malformed package manifest fields before constructing output entries', async () => {
	const root = await mkdtemp(resolve(tmpdir(), 'pluxel-modules-manifest-'))
	try {
		const cases: readonly (readonly [unknown, string])[] = [
			[null, 'Invalid package manifest'],
			[{ exports: './src/root.ts' }, 'exports must be an explicit subpath map'],
			[{ exports: [] }, 'exports must be an explicit subpath map'],
			[{ exports: { import: './src/root.ts' } }, 'exports must be an explicit subpath map'],
			[{ exports: null }, 'exports must be an explicit subpath map'],
			[{ name: 42 }, 'name must be a non-empty string'],
			[{ dependencies: [] }, 'dependencies must map package names'],
			[{ optionalDependencies: { example: false } }, 'optionalDependencies must map package names'],
			[{ peerDependenciesMeta: { example: { optional: 'yes' } } }, 'peerDependenciesMeta must map'],
			[{ pluxel: 'artifacts' }, 'pluxel must be an object'],
		]
		for (const [manifest, message] of cases) {
			await writeFile(resolve(root, 'package.json'), JSON.stringify(manifest))
			await expect(
				createModulesApplicationConfig({
					entry: 'src/app.ts',
					cwd: root,
					variant: 'headless',
				}),
			).rejects.toThrow(message)
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
