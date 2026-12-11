import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, onTestFinished } from 'vitest'
import {
	collectOwnDiagnostics,
	resolveScopePackages,
	runEmittedDeclarationCheck,
} from './check-emitted-declarations.mjs'

async function createWorkspaceFixture(files) {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-emitted-dts-'))
	onTestFinished(() => rm(root, { recursive: true, force: true }))
	for (const [rel, content] of Object.entries(files)) {
		const target = join(root, rel)
		await mkdir(join(target, '..'), { recursive: true })
		await writeFile(target, content, 'utf8')
	}
	return root
}

it('fails when a built package declares a dist declaration that was not emitted', async () => {
	const root = await createWorkspaceFixture({
		'packages/demo/dist/index.mjs': 'export const value = 1\n',
	})
	const outcome = await runEmittedDeclarationCheck({
		root,
		scope: 'workspace',
		packages: [
			{
				kind: 'package',
				packageRoot: join(root, 'packages/demo'),
				manifest: {
					name: '@pluxel/demo',
					exports: {
						'.': {
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
					},
				},
			},
		],
	})
	assert.equal(outcome.ok, false)
	assert.match(outcome.message, /missing declared declaration packages\/demo\/dist\/index\.d\.mts/)
})

it('validates emitted declarations and catches broken exported types', async () => {
	const validRoot = await createWorkspaceFixture({
		'packages/good/dist/index.mjs': 'export const count = 1\n',
		'packages/good/dist/index.d.mts': 'export declare const count: number\n',
	})
	const validOutcome = await runEmittedDeclarationCheck({
		root: validRoot,
		scope: 'workspace',
		packages: [
			{
				kind: 'package',
				packageRoot: join(validRoot, 'packages/good'),
				manifest: {
					name: '@pluxel/good',
					exports: {
						'.': {
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
					},
				},
			},
		],
	})
	assert.equal(validOutcome.ok, true)
	assert.equal(validOutcome.declarationCount, 1)

	const brokenRoot = await createWorkspaceFixture({
		'packages/bad/dist/index.mjs': 'export const count = 1\n',
		'packages/bad/dist/index.d.mts': 'export declare const count: MissingTypeName\n',
	})
	const brokenOutcome = await runEmittedDeclarationCheck({
		root: brokenRoot,
		scope: 'workspace',
		packages: [
			{
				kind: 'package',
				packageRoot: join(brokenRoot, 'packages/bad'),
				manifest: {
					name: '@pluxel/bad',
					exports: {
						'.': {
							types: './dist/index.d.mts',
							default: './dist/index.mjs',
						},
					},
				},
			},
		],
	})
	assert.equal(brokenOutcome.ok, false)
	assert.match(brokenOutcome.message, /MissingTypeName/)
})

it('keeps diagnostics for workspace packages resolved through node_modules symlinks while ignoring third-party node_modules', async () => {
	const root = await createWorkspaceFixture({
		'packages/core/dist/index.d.mts': 'export declare const broken: Nope\n',
		'node_modules/third-party/index.d.ts': 'export declare const ext: Nope\n',
	})
	await mkdir(join(root, 'node_modules/@pluxel'), { recursive: true })
	await symlink(join(root, 'packages/core'), join(root, 'node_modules/@pluxel/core'), 'junction')

	const { ownDiagnostics, externalDiagnostics } = collectOwnDiagnostics(
		[
			'node_modules/@pluxel/core/dist/index.d.mts(1,30): error TS2304: Cannot find name "Nope".',
			'node_modules/third-party/index.d.ts(1,27): error TS2304: Cannot find name "Nope".',
		].join('\n'),
		'node_modules/.cache/pluxel-dts-check-123/',
		root,
	)
	assert.equal(ownDiagnostics.length, 1)
	assert.match(ownDiagnostics[0], /@pluxel\/core\/dist\/index\.d\.mts/)
	assert.equal(externalDiagnostics, 1)
})

it('filters workspace, ci, and plugins scopes consistently', () => {
	const inventory = [
		{ kind: 'root', packageRoot: '/r', manifest: { name: 'root', private: true } },
		{ kind: 'package', packageRoot: '/r/packages/core', manifest: { name: '@pluxel/core' } },
		{
			kind: 'plugin',
			packageRoot: '/r/plugins/cache',
			manifest: { name: '@pluxel/plugin-cache' },
		},
		{
			kind: 'plugin',
			packageRoot: '/r/plugins/render/typst',
			manifest: { name: '@pluxel/plugin-typst' },
		},
		{
			kind: 'plugin',
			packageRoot: '/r/plugins/private',
			manifest: { name: '@pluxel/plugin-private', private: true },
		},
	]
	assert.deepEqual(
		resolveScopePackages(inventory, 'workspace').map((p) => p.manifest.name),
		['@pluxel/core', '@pluxel/plugin-cache', '@pluxel/plugin-typst'],
	)
	assert.deepEqual(
		resolveScopePackages(inventory, 'ci').map((p) => p.manifest.name),
		['@pluxel/core', '@pluxel/plugin-cache'],
	)
	assert.deepEqual(
		resolveScopePackages(inventory, 'plugins').map((p) => p.manifest.name),
		['@pluxel/plugin-cache'],
	)
})
