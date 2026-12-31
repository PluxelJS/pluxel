import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InspectionError, listWorkspacePackages, resolveImports } from '@pluxel/agent-sdk'

const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function createWorkspaceFixture() {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-inspect-resolve-'))
	roots.push(root)

	await writeFile(
		join(root, 'package.json'),
		JSON.stringify({ name: 'fixture-root', private: true }),
	)
	await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - plugins/*\n')

	// Shared library package (non-plugin)
	const protoDir = join(root, 'packages/protocol')
	await mkdir(join(protoDir, 'src'), { recursive: true })
	await writeFile(
		join(protoDir, 'package.json'),
		JSON.stringify({
			name: '@fixture/protocol',
			type: 'module',
			private: true,
			exports: {
				'.': { development: './src/index.ts', default: './dist/index.mjs' },
				'./cards': { development: './src/cards.ts', default: './dist/cards.mjs' },
			},
		}),
	)
	await writeFile(
		join(protoDir, 'src/leaf.ts'),
		[
			'export interface CardSpec {',
			'  readonly id: string',
			'}',
			'export function resolveCard(spec: CardSpec): string {',
			'  return spec.id',
			'}',
			'export const DEFAULT_WIDTH = 480',
			'export default function createDefaultCard() {',
			'  return { id: "default" }',
			'}',
		].join('\n'),
	)
	await writeFile(
		join(protoDir, 'src/cycle-a.ts'),
		"export * from './cycle-b'\nexport const fromA = 1\n",
	)
	await writeFile(
		join(protoDir, 'src/cycle-b.ts'),
		"export * from './cycle-a'\nexport const fromB = 2\n",
	)
	await writeFile(
		join(protoDir, 'src/cards.ts'),
		[
			"export { resolveCard as resolveCardReply, type CardSpec } from './leaf.js'",
			"export * from './cycle-a'",
			"export * as leafNs from './leaf.js'",
		].join('\n'),
	)
	await writeFile(
		join(protoDir, 'src/index.ts'),
		[
			"import { DEFAULT_WIDTH as width } from './leaf'",
			"export * from './cards'",
			'export { width as CARD_WIDTH }',
			"export { default } from './leaf'",
		].join('\n'),
	)

	// Plugin package with #imports and workspace dependency on @fixture/protocol
	const pluginDir = join(root, 'plugins/cards')
	await mkdir(join(pluginDir, 'src'), { recursive: true })
	await mkdir(join(pluginDir, 'node_modules/@fixture'), { recursive: true })
	await symlink(protoDir, join(pluginDir, 'node_modules/@fixture/protocol'), 'dir')
	await writeFile(
		join(pluginDir, 'package.json'),
		JSON.stringify({
			name: '@fixture/cards',
			type: 'module',
			private: true,
			imports: {
				'#internal-helper': './src/helper.ts',
			},
			exports: {
				'.': { '@pluxel/hmr': './src/index.ts', default: './dist/index.mjs' },
				'./package.json': './package.json',
			},
		}),
	)
	await writeFile(
		join(pluginDir, 'src/helper.ts'),
		'export const formatLabel = (name: string) => name.trim()\n',
	)
	await writeFile(
		join(pluginDir, 'src/index.ts'),
		[
			"import { resolveCardReply } from '@fixture/protocol/cards'",
			"import { formatLabel } from '#internal-helper'",
			'export { resolveCardReply }',
			'export class CardsPlugin {',
			'  label = formatLabel("cards")',
			'}',
		].join('\n'),
	)

	return { root, protoDir, pluginDir }
}

describe('resolveImports and listWorkspacePackages', () => {
	it('resolves workspace packages and subpaths from workspace root without --from', async () => {
		const { root, protoDir, pluginDir } = await createWorkspaceFixture()
		const results = await resolveImports(
			['@fixture/protocol/cards', '@fixture/cards', '@fixture/nonexistent'],
			{ root },
		)

		expect(results[0]).toMatchObject({
			status: 'resolved',
			file: join(protoDir, 'src/cards.ts'),
			packageName: '@fixture/protocol',
			packageRoot: protoDir,
		})
		expect(results[1]).toMatchObject({
			status: 'resolved',
			file: join(pluginDir, 'src/index.ts'),
			packageName: '@fixture/cards',
			packageRoot: pluginDir,
		})
		expect(results[2]).toMatchObject({
			status: 'not-found',
			request: { specifier: '@fixture/nonexistent' },
		})
	})

	it('resolves relative, #import, and installed dependencies from a specific file', async () => {
		const { root, protoDir, pluginDir } = await createWorkspaceFixture()
		const from = 'plugins/cards/src/index.ts'
		const results = await resolveImports(
			[
				{ specifier: '#internal-helper', symbol: 'formatLabel' },
				'./helper#formatLabel',
				'@fixture/protocol/cards#CardSpec',
			],
			{ root, from },
		)

		expect(results[0]).toMatchObject({
			status: 'resolved',
			file: join(pluginDir, 'src/helper.ts'),
			symbol: {
				status: 'found',
				name: 'formatLabel',
				kind: 'variable',
				declaration: {
					file: join(pluginDir, 'src/helper.ts'),
					start: { line: 1, column: 14 },
				},
			},
		})
		expect(results[1]).toMatchObject({
			status: 'resolved',
			file: join(pluginDir, 'src/helper.ts'),
			symbol: { status: 'found', name: 'formatLabel', kind: 'variable' },
		})
		expect(results[2]).toMatchObject({
			status: 'resolved',
			file: join(protoDir, 'src/cards.ts'),
			symbol: {
				status: 'found',
				name: 'CardSpec',
				kind: 'interface',
				isType: true,
				declaration: {
					file: join(protoDir, 'src/leaf.ts'),
					start: { line: 1, column: 8 },
				},
				via: [join(protoDir, 'src/cards.ts')],
			},
		})
	})

	it('traces re-export chains, import-then-export aliases, export *, namespaces, default, and cycles', async () => {
		const { root, protoDir, pluginDir } = await createWorkspaceFixture()
		const results = await resolveImports(
			[
				'@fixture/cards#resolveCardReply',
				'@fixture/protocol#CARD_WIDTH',
				'@fixture/protocol#fromB',
				'@fixture/protocol#leafNs',
				'@fixture/protocol#default',
				'@fixture/protocol#missingSymbol',
			],
			{ root },
		)

		// Cross-package re-export: plugins/cards/src/index.ts -> packages/protocol/src/cards.ts -> leaf.ts
		expect(results[0]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'found',
				name: 'resolveCardReply',
				kind: 'function',
				declaration: {
					file: join(protoDir, 'src/leaf.ts'),
					start: { line: 4, column: 8 },
				},
				via: [join(pluginDir, 'src/index.ts'), join(protoDir, 'src/cards.ts')],
			},
		})

		// Local import alias then re-export
		expect(results[1]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'found',
				name: 'CARD_WIDTH',
				kind: 'variable',
				declaration: {
					file: join(protoDir, 'src/leaf.ts'),
					start: { line: 7, column: 14 },
				},
			},
		})

		// Through cyclic export * barrel without infinite loop
		expect(results[2]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'found',
				name: 'fromB',
				kind: 'variable',
				declaration: {
					file: join(protoDir, 'src/cycle-b.ts'),
					start: { line: 2, column: 14 },
				},
			},
		})

		// Namespace re-export points to target module entry
		expect(results[3]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'found',
				name: 'leafNs',
				kind: 'namespace',
				declaration: {
					file: join(protoDir, 'src/leaf.ts'),
					start: { line: 1, column: 1 },
				},
			},
		})

		// Default re-export
		expect(results[4]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'found',
				name: 'default',
				kind: 'function',
				declaration: {
					file: join(protoDir, 'src/leaf.ts'),
					start: { line: 8, column: 1 },
				},
			},
		})

		// Missing symbol reports honest not-found
		expect(results[5]).toMatchObject({
			status: 'resolved',
			symbol: {
				status: 'not-found',
				name: 'missingSymbol',
			},
		})
	})

	it('collects static exports including expanded star re-exports', async () => {
		const { root } = await createWorkspaceFixture()
		const [res] = await resolveImports(['@fixture/protocol'], { root, includeExports: true })
		expect(res?.status).toBe('resolved')
		if (res?.status !== 'resolved') return
		const names = res.exports?.entries.map((entry) => entry.name)
		expect(res.exports?.status).toBe('complete')
		expect(names).toEqual(
			expect.arrayContaining([
				'CARD_WIDTH',
				'CardSpec',
				'default',
				'fromA',
				'fromB',
				'leafNs',
				'resolveCardReply',
			]),
		)
	})

	it('lists workspace packages with subpaths, plugin flags, and filters', async () => {
		const { root } = await createWorkspaceFixture()
		const all = await listWorkspacePackages({ root })
		expect(all.map((p) => p.name)).toEqual(['fixture-root', '@fixture/protocol', '@fixture/cards'])
		expect(all[1]).toMatchObject({
			name: '@fixture/protocol',
			relativeRoot: 'packages/protocol',
			isPlugin: false,
			exports: ['.', './cards'],
		})
		expect(all[2]).toMatchObject({
			name: '@fixture/cards',
			relativeRoot: 'plugins/cards',
			isPlugin: true,
			exports: ['.', './package.json'],
		})

		const pluginsOnly = await listWorkspacePackages({ root, pluginsOnly: true })
		expect(pluginsOnly.map((p) => p.name)).toEqual(['@fixture/cards'])

		const filtered = await listWorkspacePackages({ root, filter: 'proto' })
		expect(filtered.map((p) => p.name)).toEqual(['@fixture/protocol'])
	})

	it('rejects invalid inputs and honors AbortSignal', async () => {
		const { root } = await createWorkspaceFixture()
		await expect(resolveImports([], { root })).rejects.toThrow(InspectionError)
		await expect(resolveImports(['@fixture/cards'], { root, from: 'missing.ts' })).rejects.toThrow(
			InspectionError,
		)
		const controller = new AbortController()
		controller.abort()
		await expect(
			resolveImports(['@fixture/cards'], { root, signal: controller.signal }),
		).rejects.toMatchObject({ code: 'aborted' })
	})
})
