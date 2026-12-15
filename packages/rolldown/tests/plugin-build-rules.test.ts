import { readFile, writeFile } from 'node:fs/promises'
import { createDiskFixture } from '@pluxel/test/fixtures'
import { resolve } from 'pathe'
import { describe, expect, it } from 'vitest'
import { runRules } from '../src/cli/rules'
import {
	applyCompilerInputOptions,
	createPluginTransformOptions,
} from '../src/tsdown/input-options'

const basicManifest = JSON.stringify(
	{
		name: 'pluxel-cli-build-fixture',
		version: '1.0.0',
		type: 'module',
		exports: {
			'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
		},
		devDependencies: {
			'pluxel-plugin-beta': '^0.5.0',
		},
		peerDependencies: {
			'@pluxel/core': '^1.1.0',
			'pluxel-plugin-alpha': '^1.0.0',
			'pluxel-plugin-beta': '^0.5.0',
			'pluxel-plugin-stale': '^9.0.0',
		},
		peerDependenciesMeta: {
			'pluxel-plugin-beta': { optional: true },
			'pluxel-plugin-stale': { optional: true },
		},
		optionalDependencies: {},
		pluxel: {
			pluginPackages: {
				'pluxel-plugin-alpha': 'required',
				'pluxel-plugin-beta': 'optional',
			},
		},
	},
	null,
	2,
)

describe('plugin package rules and compiler input option composition', () => {
	it('merges object and hook inputOptions while preserving legacy decorator invariants', async () => {
		const compiler = { transform: createPluginTransformOptions() }
		const define = { __FIXTURE_DEFINE__: '"retained-define"' }

		const objectMerged = applyCompilerInputOptions(
			{
				transform: {
					define,
					decorator: { legacy: false, emitDecoratorMetadata: true },
				},
			},
			compiler,
		) as {
			transform?: {
				define?: Record<string, string>
				decorator?: { legacy?: boolean; emitDecoratorMetadata?: boolean }
			}
		}
		expect(objectMerged.transform?.define).toEqual(define)
		expect(objectMerged.transform?.decorator?.legacy).toBe(true)
		expect(objectMerged.transform?.decorator?.emitDecoratorMetadata).toBe(true)

		const hookMerged = applyCompilerInputOptions(
			(options) => ({
				...options,
				transform: { ...options.transform, define },
			}),
			compiler,
		)
		expect(typeof hookMerged).toBe('function')
		const hookResult = await (
			hookMerged as (
				options: Record<string, unknown>,
				format: string,
				context: Record<string, unknown>,
			) => Promise<{
				transform?: {
					define?: Record<string, string>
					decorator?: { legacy?: boolean }
				}
			}>
		)({ external: ['extra-dep'] }, 'es', {})
		expect(hookResult.transform?.define).toEqual(define)
		expect(hookResult.transform?.decorator?.legacy).toBe(true)
	})

	it('rejects an incorrect Plugin dependency role without writing any manifest field', async () => {
		await using fixture = await createDiskFixture({ 'package.json': basicManifest })
		const packageJsonPath = resolve(fixture.path, 'package.json')
		const manifest = JSON.parse(basicManifest)
		delete manifest.peerDependencies['pluxel-plugin-alpha']
		manifest.dependencies = { 'pluxel-plugin-alpha': '^1.0.0' }
		const original = JSON.stringify(manifest, null, 2)
		await writeFile(packageJsonPath, original)
		await expect(
			runRules({
				packageJsonPath,
				pluginUsages: new Map([['pluxel-plugin-alpha', 'required']]),
			}),
		).rejects.toThrow(/peerDependencies\.pluxel-plugin-alpha/)
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it('reports missing control declarations without editing root or published exports', async () => {
		const original = JSON.stringify({
			name: 'control-exports',
			type: 'module',
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			exports: { types: './dist/index.d.mts', import: './dist/index.mjs' },
			publishConfig: { exports: { '.': './dist/index.mjs', './extra': './dist/extra.mjs' } },
		})
		await using fixture = await createDiskFixture({ 'package.json': original })
		const packageJsonPath = resolve(fixture.path, 'package.json')
		const messages = await runRules({
			packageJsonPath,
			pluginUsages: new Map(),
			artifactRoot: 'dist',
			control: true,
		})
		expect(messages).toContainEqual(expect.stringContaining('./dist/control/manifest.json'))
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it('rejects an author-owned control export without rewriting the package manifest', async () => {
		const original = JSON.stringify({
			name: 'author-control',
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			exports: { '.': './dist/index.mjs', './control': './author.mjs' },
		})
		await using fixture = await createDiskFixture({ 'package.json': original })
		const packageJsonPath = resolve(fixture.path, 'package.json')
		await expect(
			runRules({ packageJsonPath, pluginUsages: new Map(), artifactRoot: 'dist', control: true }),
		).rejects.toThrow(/belongs to the author/)
		expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
	})

	it.each([false, true])(
		'preserves an explicitly declared Host peer with optional=%s',
		async (optional) => {
			const declaration = {
				name: 'author-host-peer',
				peerDependencies: { '@pluxel/core': '^1.1.0', '@pluxel/host': '^1.1.0' },
				peerDependenciesMeta: { '@pluxel/host': { optional } },
			}
			await using fixture = await createDiskFixture({
				'package.json': JSON.stringify(declaration),
			})
			const packageJsonPath = resolve(fixture.path, 'package.json')
			await runRules({
				packageJsonPath,
				pluginUsages: new Map(),
				artifactRoot: 'dist',
				control: true,
			})
			const updated = JSON.parse(await readFile(packageJsonPath, 'utf8'))
			expect(updated.peerDependencies).toEqual(declaration.peerDependencies)
			expect(updated.peerDependenciesMeta).toEqual(declaration.peerDependenciesMeta)
			expect(updated).toEqual(declaration)
		},
	)

	it.each([
		{
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			peerDependenciesMeta: { '@pluxel/core': { optional: true } },
		},
		{ devDependencies: { '@pluxel/core': '^1.1.0' } },
		{ dependencies: { '@pluxel/core': '^1.1.0' } },
		{ peerDependencies: { '@pluxel/core': '^1.1.0' }, dependencies: { '@pluxel/core': '^1.1.0' } },
		{
			peerDependencies: { '@pluxel/core': '^1.1.0' },
			optionalDependencies: { '@pluxel/core': '^1.1.0' },
		},
	])(
		'rejects undeclared or nested Core runtime ownership without writing the package: %j',
		async (fields) => {
			const original = JSON.stringify({ name: 'missing-control-core-peer', ...fields })
			await using fixture = await createDiskFixture({ 'package.json': original })
			const packageJsonPath = resolve(fixture.path, 'package.json')
			await expect(
				runRules({ packageJsonPath, pluginUsages: new Map(), artifactRoot: 'dist', control: true }),
			).rejects.toThrow(/Invalid generated control dependency declarations/)
			expect(await readFile(packageJsonPath, 'utf8')).toBe(original)
		},
	)
})
