import { spawnSync } from 'node:child_process'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RpcStub } from 'capnweb'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { createCoreContextHost } from '@pluxel/core/host'
import { createCoreInternalTestHost } from '@pluxel/core/internal/test'
import { describe, expect, it } from 'vitest'
import {
	createCommandClient,
	openCapnwebSession,
	readCommandFailure,
	type CommandGatewayRpc,
} from '../src/capnweb'
import { renderCommandDeclarations } from '../src/manifest'
import {
	Commands,
	commands,
	createCommandGateway,
	defineCommandApi,
	defineCommandSpec,
	definePluginCommands,
} from '../src/pluxel'
import { Type } from '../src/typebox'

class NoteNotFound extends TaggedError('note_not_found')<{
	readonly message: string
	readonly id: string
}> {
	override readonly name = 'NoteNotFound'
	readonly code = 'note_not_found'
}

class QuotaExceeded extends TaggedError('quota_exceeded')<{
	readonly message: string
}> {
	override readonly name = 'QuotaExceeded'
	readonly code = 'quota_exceeded'
}

@Plugin()
class CatalogDemoPlugin extends BasePlugin {
	override init() {
		this.ctx.service(Commands).register(catalogCommands, {
			notes: {
				'read-note': ({ id }) => Result.ok({ id, text: `body:${id}` }),
				count: ({ text }) => Result.ok(text.length),
			},
			notes_archive: {
				list: () => Result.ok([]),
			},
			users: {
				list: () => Result.ok([{ id: 'u1', name: 'Alice' }]),
				fetchUserProfile: ({ id }) => Result.ok({ id, displayName: `User ${id}`, verified: true }),
			},
			billing: {
				create_invoice: ({ amount }) => Result.ok({ invoiceId: `inv-${amount}` }),
			},
			weather: {
				forecast: ({ city }) => Result.ok({ city, summary: '晴' }),
				advisory: () => Result.ok({ text: '暴雨蓝色预警' }),
			},
			tree: {
				inspect: ({ root }) => Result.ok(root),
			},
		})
	}
}

const catalogRef = definePluginRef<CatalogDemoPlugin>()

const treeNodeSchema = Type.Recursive(
	(self) =>
		Type.Object({
			label: Type.String(),
			children: Type.Optional(Type.Array(self)),
		}),
	{ $id: 'TreeNode' },
)

const catalogCommands = definePluginCommands(catalogRef, {
	notes: {
		'read-note': defineCommandSpec({
			title: 'Read Note',
			description: 'Read a single markdown note by identifier.',
			keywords: ['docs', 'markdown'],
			input: Type.Object({
				/** Unique note identifier. */
				id: Type.String(),
			}),
			output: Type.Object({ id: Type.String(), text: Type.String() }),
			annotations: { effect: 'read' },
			errors: [QuotaExceeded, NoteNotFound],
		}),
		count: defineCommandSpec({
			description: 'Count characters in note text.',
			input: Type.Object({ text: Type.String() }),
			output: Type.Integer(),
			annotations: { effect: 'read' },
		}),
	},
	notes_archive: {
		list: defineCommandSpec({
			description: 'List archived notes.',
			input: Type.Object({}),
			output: Type.Array(Type.String()),
			annotations: { effect: 'read' },
		}),
	},
	users: {
		list: defineCommandSpec({
			description: 'List active workspace users.',
			input: Type.Object({}),
			output: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
			annotations: { effect: 'read' },
		}),
		fetchUserProfile: defineCommandSpec({
			description: 'Fetch detailed profile information for one member.',
			input: Type.Object({ id: Type.String() }),
			output: Type.Object({
				id: Type.String(),
				displayName: Type.String(),
				verified: Type.Boolean(),
			}),
			annotations: { effect: 'read' },
		}),
	},
	billing: {
		create_invoice: defineCommandSpec({
			description: 'Create a customer invoice.',
			input: Type.Object({ amount: Type.Number() }),
			output: Type.Object({ invoiceId: Type.String() }),
			annotations: { effect: 'write' },
		}),
	},
	weather: {
		forecast: defineCommandSpec({
			title: '天气预报',
			description: '查询城市天气预报与实时气温。',
			keywords: ['气象'],
			input: Type.Object({ city: Type.String() }),
			output: Type.Object({ city: Type.String(), summary: Type.String() }),
			annotations: { effect: 'read' },
		}),
		advisory: defineCommandSpec({
			description: '获取极端灾害警报信息。',
			input: Type.Object({}),
			output: Type.Object({ text: Type.String() }),
			annotations: { effect: 'read' },
		}),
	},
	tree: {
		inspect: defineCommandSpec({
			description: 'Inspect a recursive node tree.',
			input: Type.Object({ root: treeNodeSchema }),
			output: treeNodeSchema,
			annotations: { effect: 'read' },
		}),
	},
})

const catalogApi = defineCommandApi({
	notes: catalogCommands.notes,
	notes_archive: catalogCommands.notes_archive,
	users: catalogCommands.users,
	billing: catalogCommands.billing,
	weather: catalogCommands.weather,
	tree: catalogCommands.tree,
})

function createCommandsHost() {
	const commandService = commands()
	return createCoreInternalTestHost(
		{},
		{
			createRootContext: (config) =>
				createCoreContextHost({
					...config,
					services: commandService.provides,
					createLifecycleHooks: commandService.lifecycle,
				}).createRoot(),
		},
	)
}

function findPackageRoot(entryPath: string): string {
	let dir = dirname(entryPath)
	while (!existsSync(join(dir, 'package.json'))) {
		const parent = dirname(dir)
		if (parent === dir) throw new Error(`Could not locate package.json from ${entryPath}`)
		dir = parent
	}
	return dir
}

describe('CommandGateway catalog and declarations', () => {
	it('disables catalog by default and rejects mounting catalog on sessions when disabled', async () => {
		const gateway = await createCommandGateway(catalogApi)
		expect(gateway.catalog).toBeUndefined()

		await using host = createCommandsHost()
		const directory = host.ctx.service(Commands)
		expect(() =>
			// @ts-expect-error catalog: true is rejected at compile time when gateway has no catalog
			openCapnwebSession(gateway, directory, { catalog: true }),
		).toThrow(
			expect.objectContaining({
				_tag: 'CommandConfigError',
				details: { field: 'catalog' },
			}),
		)
	})

	it('searches ASCII camelCase/delimiters, CJK bigrams + unigram fallback, prefix scoping, includeDetails, hasMore, and maxResponseBytes', async () => {
		const gateway = await createCommandGateway(catalogApi, { catalog: true })
		const catalog = gateway.catalog

		// ASCII camelCase splitting: fetchUserProfile matches "profile" and "fetch"
		const camelHit = catalog.search({ query: 'profile' })
		expect(camelHit.items[0]?.path).toBe('users.fetchUserProfile')
		expect(camelHit.items[0]?.command).toBeUndefined()

		// Delimiter splitting: hyphenated read-note & underscored create_invoice
		const readNoteHit = catalog.search({ query: 'read note' })
		expect(readNoteHit.items[0]?.path).toBe('notes.read-note')
		expect(readNoteHit.items[0]?.title).toBe('Read Note')
		expect(readNoteHit.items[0]?.annotations).toEqual({ effect: 'read' })
		expect(catalog.search({ query: 'invoice' }).items[0]?.path).toBe('billing.create_invoice')

		// CJK bigram match: 天气预报 -> 天气 / 预报
		const cjkBigram = catalog.search({ query: '天气预报' })
		expect(cjkBigram.items[0]?.path).toBe('weather.forecast')

		// CJK intra-word match: single Han char '警' matches advisory ('警报'); '报' ranks forecast ('预报' in title + description) above advisory ('警报' in description only)
		const cjkUnigram = catalog.search({ query: '警' })
		expect(cjkUnigram.items.map((item) => item.path)).toEqual(['weather.advisory'])
		const cjkSharedUnigram = catalog.search({ query: '报' })
		expect(cjkSharedUnigram.items.map((item) => item.path)).toEqual([
			'weather.forecast',
			'weather.advisory',
		])

		// Prefix scoping: prefix 'notes' matches notes.* and NOT notes_archive.list
		const scoped = catalog.search({ prefix: 'notes' })
		expect(scoped.items.map((item) => item.path)).toEqual(['notes.count', 'notes.read-note'])
		expect(scoped.hasMore).toBe(false)
		expect(catalog.search({ prefix: 'notes.read-note' }).items.map((i) => i.path)).toEqual([
			'notes.read-note',
		])

		// limit & hasMore pagination flag
		const page = catalog.search({ limit: 3 })
		expect(page.items).toHaveLength(3)
		expect(page.hasMore).toBe(true)
		const all = catalog.search({ limit: 20 })
		expect(all.items).toHaveLength(gateway.manifest.commands.length)
		expect(all.hasMore).toBe(false)

		// includeDetails attaches full CommandManifestMember to top N items
		const detailed = catalog.search({ prefix: 'notes', limit: 2, includeDetails: 1 })
		expect(detailed.items[0]?.command).toBeDefined()
		expect(detailed.items[0]?.command?.path).toBe('notes.count')
		expect(detailed.items[1]?.command).toBeUndefined()

		// maxResponseBytes strictly bounds serialized search response size even with includeDetails > 0
		const utf8 = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength
		const noteMemberBytes = utf8(
			gateway.manifest.commands.find((c) => c.path === 'notes.read-note')!,
		)
		const tightGateway = await createCommandGateway(catalogApi, {
			catalog: { maxResponseBytes: noteMemberBytes },
		})
		const budgetLimited = tightGateway.catalog.search({
			query: 'read-note',
			limit: 2,
			includeDetails: 2,
		})
		expect(budgetLimited.items[0]?.path).toBe('notes.read-note')
		expect(budgetLimited.items[0]?.command).toBeUndefined()
		expect(utf8(budgetLimited)).toBeLessThanOrEqual(noteMemberBytes)

		const pageBudget = await createCommandGateway(catalogApi, {
			catalog: { maxResponseBytes: noteMemberBytes },
		})
		const truncated = pageBudget.catalog.search({ limit: 8, includeDetails: 2 })
		expect(utf8(truncated)).toBeLessThanOrEqual(noteMemberBytes)
		expect(truncated.hasMore).toBe(true)
		expect(truncated.items.length).toBeLessThan(gateway.manifest.commands.length)

		// Validation errors locally and over Cap'n Web RPC (invalid_catalog_query)
		expect(() => catalog.search({ limit: 0 })).toThrow(TypeError)
		expect(() => catalog.search({ limit: 2, includeDetails: 3 })).toThrow(TypeError)
		expect(() => catalog.search({ prefix: 'bad prefix' })).toThrow(TypeError)
		expect(() => catalog.search({ unknownOpt: true } as never)).toThrow(TypeError)
		await expect(
			createCommandGateway(catalogApi, { catalog: { unknown: 1 } as never }),
		).rejects.toMatchObject({ _tag: 'CommandConfigError', details: { field: 'unknown' } })

		await using host = createCommandsHost()
		using rpc = new RpcStub(openCapnwebSession(gateway, host.ctx.service(Commands)))
		const rpcError = await rpc.catalog.search({ limit: 0 }).catch((e) => e)
		expect(readCommandFailure(rpcError)).toMatchObject({
			_tag: 'CommandRejectedError',
			reason: 'invalid_catalog_query',
		})
	})

	it('distinguishes whole titles and individual keywords from shared words and longer phrases', async () => {
		const spec = (title: string, keywords: string[]) =>
			defineCommandSpec({
				title,
				description: 'Manage a plugin package',
				keywords,
				input: Type.Object({}),
				output: Type.Null(),
				annotations: { effect: 'write' },
			})
		const defs = definePluginCommands(catalogRef, {
			confirm: spec('确认安装插件', ['Add', 'Package', 'ops.install', 'install']),
			install: spec('安装插件', ['Add Package', '📦']),
		})
		const { catalog } = await createCommandGateway(defineCommandApi({ ops: defs }), {
			catalog: true,
		})
		for (const query of ['安装插件', '  ADD   package ', '📦', 'ops.install', 'install']) {
			const page = catalog.search({ query, limit: 1 })
			expect(page.items[0]?.path).toBe('ops.install')
			expect(page.hasMore).toBe(query !== '📦')
		}
		expect(catalog.search({ query: '确认安装插件', prefix: 'ops' }).items[0]?.path).toBe(
			'ops.confirm',
		)
		expect(catalog.search({ query: '安装插件', prefix: 'ops.confirm' }).items[0]?.path).toBe(
			'ops.confirm',
		)
	})

	it('bounds the ranked page without changing late hits, ties, or segment order', async () => {
		const specs = Object.fromEntries(
			Array.from(
				{ length: 40 },
				(_, i) =>
					[
						'item' + i,
						defineCommandSpec({
							description: i === 39 ? 'Inspect reports 查看周报' : 'Inspect a record',
							input: Type.Object({}),
							output: Type.Null(),
							annotations: { effect: 'read' },
						}),
					] as const,
			),
		)
		const defs = definePluginCommands(catalogRef, {
			'alpha-x': { inspect: specs.item0! },
			alpha: specs,
			alpha2: { inspect: specs.item0! },
		})
		const { catalog } = await createCommandGateway(defineCommandApi(defs), { catalog: true })
		const page = catalog.search({ prefix: 'alpha', limit: 2 })
		expect(page.items.map((item) => item.path)).toEqual(['alpha.item0', 'alpha.item1'])
		expect(page.hasMore).toBe(true)
		expect(catalog.search({ prefix: 'alpha-x' }).items.map((item) => item.path)).toEqual([
			'alpha-x.inspect',
		])
		expect(catalog.search({ prefix: 'alph' })).toEqual({ items: [], hasMore: false })
		expect(catalog.search({ query: 'pha.ite', prefix: 'alpha', limit: 1 }).items[0]?.path).toBe(
			'alpha.item0',
		)
		expect(catalog.search({ query: 'pha-x.insp' }).items[0]?.path).toBe('alpha-x.inspect')

		for (const query of ['inspect 周报', 'item', 'alpha.item39']) {
			const all = catalog.search({ query, limit: 50 })
			expect(all.hasMore).toBe(false)
			for (const limit of [1, 2, 7, 20]) {
				const bounded = catalog.search({ query, limit })
				expect(bounded.items).toEqual(all.items.slice(0, limit))
				expect(bounded.hasMore).toBe(all.items.length > limit)
			}
		}
		expect(catalog.search({ query: 'inspect 周报', limit: 1 }).items[0]?.path).toBe('alpha.item39')
	})

	it('rejects an inconsistent default but caps the implicit page size to the configured limit', async () => {
		const { catalog } = await createCommandGateway(catalogApi, { catalog: { maxSearchLimit: 1 } })
		expect(catalog.search().items).toHaveLength(1)
		await expect(
			createCommandGateway(catalogApi, { catalog: { maxSearchLimit: 1, defaultSearchLimit: 2 } }),
		).rejects.toMatchObject({
			_tag: 'CommandConfigError',
			details: { field: 'defaultSearchLimit' },
		})
	})

	it('catalog.get returns a 3-way discriminated union (ok / not_found / too_large)', async () => {
		const gateway = await createCommandGateway(catalogApi, { catalog: true })
		const countMember = gateway.manifest.commands.find((c) => c.path === 'notes.count')!
		const readMember = gateway.manifest.commands.find((c) => c.path === 'notes.read-note')!
		const countBytes = new TextEncoder().encode(JSON.stringify(countMember)).byteLength
		const readBytes = new TextEncoder().encode(JSON.stringify(readMember)).byteLength

		// Budget fits notes.count, does not fit notes.count + notes.read-note
		const maxResponseBytes = countBytes + Math.floor(readBytes / 2)
		const tightGateway = await createCommandGateway(catalogApi, {
			catalog: { maxResponseBytes },
		})

		const items = tightGateway.catalog.get({
			paths: ['notes.count', 'notes.missing', 'notes.read-note'],
		})
		expect(items).toEqual([
			{ status: 'ok', path: 'notes.count', command: countMember },
			{ status: 'not_found', path: 'notes.missing' },
			{
				status: 'too_large',
				path: 'notes.read-note',
				bytes: readBytes,
				maxBytes: maxResponseBytes,
			},
		])
	})

	it('budgets serialized lookup envelopes, repeated paths, UTF-8 and missing statuses', async () => {
		const { catalog } = await createCommandGateway(catalogApi, { catalog: true })
		const paths = ['weather.forecast', 'weather.unknown']
		const full = catalog.get({ paths })
		const maxResponseBytes = Buffer.byteLength(JSON.stringify(full))
		const exact = await createCommandGateway(catalogApi, { catalog: { maxResponseBytes } })
		expect(exact.catalog.get({ paths })).toEqual(full)
		const short = await createCommandGateway(catalogApi, {
			catalog: { maxResponseBytes: maxResponseBytes - 1 },
		})
		const limited = short.catalog.get({ paths })
		expect(limited.map((item) => item.status)).toEqual(['too_large', 'not_found'])
		expect(Buffer.byteLength(JSON.stringify(limited))).toBeLessThan(maxResponseBytes)
		const repeated = exact.catalog.get({ paths: ['weather.forecast', 'weather.forecast'] })
		expect(Buffer.byteLength(JSON.stringify(repeated))).toBeLessThanOrEqual(maxResponseBytes)
		expect(() => exact.catalog.get({ paths: Array(50).fill('missing') })).toThrow(
			expect.objectContaining({ _tag: 'CommandRejectedError', reason: 'response_too_large' }),
		)
	})

	it('catalog.manifest returns v6 with sorted errorReasons included in contractHash', async () => {
		const gateway = await createCommandGateway(catalogApi, { catalog: true })
		const manifest = gateway.catalog.manifest()
		expect(manifest).toBe(gateway.manifest)
		expect(manifest.schemaVersion).toBe(6)
		const readEntry = manifest.commands.find((c) => c.path === 'notes.read-note')!
		expect(readEntry.errorReasons).toEqual(['note_not_found', 'quota_exceeded'])

		// Same command without errors produces a different contractHash
		const noErrDefs = definePluginCommands(catalogRef, {
			notes: {
				'read-note': defineCommandSpec({
					description: catalogCommands.notes['read-note'].description,
					input: catalogCommands.notes['read-note'].input,
					output: catalogCommands.notes['read-note'].output,
					annotations: catalogCommands.notes['read-note'].annotations,
				}),
			},
		})
		const altGateway = await createCommandGateway(
			defineCommandApi({ notes: { 'read-note': noErrDefs.notes['read-note'] } }),
			{ catalog: true },
		)
		const altEntry = altGateway.catalog.manifest().commands[0]!
		expect(altEntry.errorReasons).toBeUndefined()
		expect(altEntry.contractHash).not.toBe(readEntry.contractHash)
	})

	it('catalog.declarations caches full output, supports subsets, enforces response_too_large, and passes standalone tsc --noEmit with ONLY capnweb in node_modules', async () => {
		const gateway = await createCommandGateway(catalogApi, { catalog: true })
		const full1 = gateway.catalog.declarations()
		const full2 = gateway.catalog.declarations()
		expect(full1).toBe(full2)
		expect(full1.digest).toBe(gateway.manifest.digest)
		expect(full1.declarations).toContain("import type { RpcStub, RpcTarget } from 'capnweb';")
		expect(full1.declarations).not.toContain('@pluxel/')
		expect(full1.declarations).toContain('"notes.read-note"')
		expect(full1.declarations).toContain('"note_not_found" | "quota_exceeded"')

		// Subset declarations (deduplicates paths, rejects unknown path with CommandNotFoundError)
		const subset = gateway.catalog.declarations({
			paths: ['notes.read-note', 'notes.count', 'notes.read-note'],
		})
		expect(subset.digest).toBe(gateway.manifest.digest)
		expect(subset.declarations).toContain('"notes.read-note"')
		expect(subset.declarations).toContain('"notes.count"')
		expect(subset.declarations).not.toContain('"billing.create_invoice"')
		expect(() => gateway.catalog.declarations({ paths: ['notes.missing'] })).toThrow(
			expect.objectContaining({ _tag: 'CommandNotFoundError' }),
		)

		// response_too_large budget error for both full and subset declarations (and via RPC)
		const fullBytes = new TextEncoder().encode(full1.declarations).byteLength
		const subsetBytes = new TextEncoder().encode(subset.declarations).byteLength
		const tightGateway = await createCommandGateway(catalogApi, {
			catalog: { maxResponseBytes: Math.min(fullBytes, subsetBytes) - 1 },
		})
		expect(() => tightGateway.catalog.declarations()).toThrow(
			expect.objectContaining({
				_tag: 'CommandRejectedError',
				reason: 'response_too_large',
				details: { bytes: fullBytes, maxBytes: Math.min(fullBytes, subsetBytes) - 1 },
			}),
		)
		expect(() =>
			tightGateway.catalog.declarations({ paths: ['notes.read-note', 'notes.count'] }),
		).toThrow(
			expect.objectContaining({
				_tag: 'CommandRejectedError',
				reason: 'response_too_large',
				details: { bytes: subsetBytes, maxBytes: Math.min(fullBytes, subsetBytes) - 1 },
			}),
		)

		await using host = createCommandsHost()
		using rpc = new RpcStub(openCapnwebSession(tightGateway, host.ctx.service(Commands)))
		const rpcBudgetErr = await rpc.catalog.declarations().catch((e) => e)
		expect(readCommandFailure(rpcBudgetErr)).toMatchObject({
			_tag: 'CommandRejectedError',
			reason: 'response_too_large',
		})

		// Real standalone tsc --noEmit verification in an isolated temp dir containing ONLY capnweb
		const req = createRequire(import.meta.url)
		const capnwebRoot = findPackageRoot(req.resolve('capnweb'))
		const tsRoot = findPackageRoot(req.resolve('typescript'))
		const tscBin = join(tsRoot, 'bin/tsc')

		const tempDir = mkdtempSync(join(tmpdir(), 'pluxel-commands-dts-'))
		try {
			const nodeModulesDir = join(tempDir, 'node_modules')
			mkdirSync(nodeModulesDir, { recursive: true })
			symlinkSync(capnwebRoot, join(nodeModulesDir, 'capnweb'), 'dir')

			// Verify ZERO @pluxel/* packages exist in tempDir/node_modules
			expect(readdirSync(nodeModulesDir)).toEqual(['capnweb'])

			writeFileSync(join(tempDir, 'commands.d.ts'), full1.declarations, 'utf8')
			writeFileSync(
				join(tempDir, 'tsconfig.json'),
				JSON.stringify(
					{
						compilerOptions: {
							target: 'ES2024',
							module: 'ESNext',
							moduleResolution: 'bundler',
							lib: ['ES2024', 'ESNext.Disposable', 'DOM'],
							strict: true,
							noEmit: true,
							skipLibCheck: true,
							types: [],
						},
						include: ['commands.d.ts', 'valid.ts'],
					},
					null,
					2,
				),
				'utf8',
			)
			writeFileSync(
				join(tempDir, 'valid.ts'),
				[
					"import type { CommandClient, CommandPaths } from './commands';",
					'',
					"export async function verifyClient(client: CommandClient<CommandPaths>, subset: CommandClient<Pick<CommandPaths, 'notes.read-note'>>) {",
					"  const note = client.invoke('notes.read-note', { id: 'n1' });",
					"  const subNote = await subset.invoke('notes.read-note', { id: 'n2' });",
					"  const len: number = await client.invoke('notes.count', { text: note.text });",
					"  const users = client.invoke('users.list', {});",
					'  const profiles: ReadonlyArray<{ readonly id: string; readonly displayName: string; readonly verified: boolean }> = await users.map((u) =>',
					"    client.invoke('users.fetchUserProfile', { id: u.id }),",
					'  );',
					"  const tree = await client.invoke('tree.inspect', {",
					"    root: { label: 'root', children: [{ label: 'leaf' }] },",
					'  });',
					'  return { len, profiles, label: tree.label, subText: subNote.text };',
					'}',
					'',
				].join('\n'),
				'utf8',
			)

			// 1) Valid usage compiles cleanly with zero errors
			const validResult = spawnSync(
				process.execPath,
				[tscBin, '--noEmit', '--pretty', 'false', '-p', join(tempDir, 'tsconfig.json')],
				{ cwd: tempDir, encoding: 'utf8' },
			)
			expect(
				validResult.status,
				`Expected tsc --noEmit to pass:\n${validResult.stdout}\n${validResult.stderr}\n--- commands.d.ts ---\n${full1.declarations}`,
			).toBe(0)

			// 2) Wrong path must fail tsc --noEmit
			writeFileSync(
				join(tempDir, 'bad-path.ts'),
				[
					"import type { CommandClient } from './commands';",
					'export function badPath(client: CommandClient) {',
					"  return client.invoke('notes.does_not_exist', {});",
					'}',
					'',
				].join('\n'),
				'utf8',
			)
			writeFileSync(
				join(tempDir, 'tsconfig.bad-path.json'),
				JSON.stringify({
					extends: './tsconfig.json',
					include: ['commands.d.ts', 'bad-path.ts'],
				}),
				'utf8',
			)
			const badPathResult = spawnSync(
				process.execPath,
				[tscBin, '--noEmit', '--pretty', 'false', '-p', join(tempDir, 'tsconfig.bad-path.json')],
				{ cwd: tempDir, encoding: 'utf8' },
			)
			expect(badPathResult.status).not.toBe(0)
			expect(badPathResult.stdout + badPathResult.stderr).toContain('notes.does_not_exist')

			// 3) Wrong input shape must fail tsc --noEmit
			writeFileSync(
				join(tempDir, 'bad-input.ts'),
				[
					"import type { CommandClient } from './commands';",
					'export function badInput(client: CommandClient) {',
					"  return client.invoke('notes.read-note', { id: 123 });",
					'}',
					'',
				].join('\n'),
				'utf8',
			)
			writeFileSync(
				join(tempDir, 'tsconfig.bad-input.json'),
				JSON.stringify({
					extends: './tsconfig.json',
					include: ['commands.d.ts', 'bad-input.ts'],
				}),
				'utf8',
			)
			const badInputResult = spawnSync(
				process.execPath,
				[tscBin, '--noEmit', '--pretty', 'false', '-p', join(tempDir, 'tsconfig.bad-input.json')],
				{ cwd: tempDir, encoding: 'utf8' },
			)
			expect(badInputResult.status).not.toBe(0)
			expect(badInputResult.stdout + badInputResult.stderr).toContain('number')
		} finally {
			rmSync(tempDir, { recursive: true, force: true })
		}
	})

	it('renders valid TypeScript under strict and exactOptionalPropertyTypes for open objects with nested optionals, typed additionalProperties, and unnamed recursive schemas', async () => {
		const unnamedRecursive = Type.Recursive((self) =>
			Type.Object({
				value: Type.String(),
				next: Type.Optional(self),
			}),
		)
		const complexDefs = definePluginCommands(catalogRef, {
			edge: {
				openNested: defineCommandSpec({
					description: 'Open object with nested optional fields.',
					input: Type.Object(
						{
							nestedOpen: Type.Object(
								{ opt: Type.Optional(Type.String()) },
								{ additionalProperties: true },
							),
							nestedClosed: Type.Object({ opt: Type.Optional(Type.String()) }),
							items: Type.Array(Type.Object({ opt: Type.Optional(Type.String()) })),
						},
						{ additionalProperties: true },
					),
					output: Type.Object(
						{
							nested: Type.Object({ a: Type.Optional(Type.String()) }),
						},
						{ additionalProperties: Type.Record(Type.String(), Type.String()) },
					),
					annotations: { effect: 'read' },
				}),
				recursive: defineCommandSpec({
					description: 'Unnamed recursive schema.',
					input: Type.Object({ head: unnamedRecursive }),
					output: unnamedRecursive,
					annotations: { effect: 'read' },
				}),
			},
		})
		const complexGateway = await createCommandGateway(
			defineCommandApi({ edge: complexDefs.edge }),
			{ catalog: true },
		)
		const { declarations } = complexGateway.catalog.declarations()
		expect(declarations).toContain('export type CommandPaths = {')
		expect(declarations).not.toContain('EdgeRecursiveEdgeRecursive')

		// Also verify CommandPaths is directly compatible with createCommandClient<CommandPaths>
		const parsed = renderCommandDeclarations(complexGateway.manifest)
		expect(parsed).toBe(declarations)

		// Compile under BOTH strict:true and exactOptionalPropertyTypes:true in isolated zero-Pluxel tempdir
		const require = createRequire(import.meta.url)
		const capnwebRoot = findPackageRoot(require.resolve('capnweb'))
		const tscBin = join(findPackageRoot(require.resolve('typescript')), 'bin/tsc')
		const tempDir = mkdtempSync(join(tmpdir(), 'pluxel-cmd-dts-edge-'))
		try {
			mkdirSync(join(tempDir, 'node_modules'), { recursive: true })
			symlinkSync(capnwebRoot, join(tempDir, 'node_modules', 'capnweb'), 'dir')
			writeFileSync(join(tempDir, 'commands.d.ts'), declarations, 'utf8')
			writeFileSync(
				join(tempDir, 'check.ts'),
				[
					"import type { CommandClient, CommandPaths } from './commands';",
					'export async function check(c: CommandClient<CommandPaths>) {',
					"  const out = await c.invoke('edge.openNested', {",
					'    nestedOpen: { opt: "a", extra: 1 },',
					'    nestedClosed: {},',
					'    items: [{}],',
					'  });',
					"  const rec = await c.invoke('edge.recursive', { head: { value: 'v', next: { value: 'n' } } });",
					'  return { a: out.nested.a, value: rec.value };',
					'}',
					'',
				].join('\n'),
				'utf8',
			)
			for (const exactOptionalPropertyTypes of [false, true]) {
				writeFileSync(
					join(tempDir, 'tsconfig.json'),
					JSON.stringify({
						compilerOptions: {
							target: 'ES2023',
							module: 'ESNext',
							moduleResolution: 'Bundler',
							strict: true,
							exactOptionalPropertyTypes,
							noEmit: true,
							skipLibCheck: true,
						},
						include: ['commands.d.ts', 'check.ts'],
					}),
					'utf8',
				)
				const result = spawnSync(
					process.execPath,
					[tscBin, '--noEmit', '--pretty', 'false', '-p', join(tempDir, 'tsconfig.json')],
					{ cwd: tempDir, encoding: 'utf8' },
				)
				expect(
					result.status,
					`exactOptionalPropertyTypes=${exactOptionalPropertyTypes} failed:\n${result.stdout}\n${result.stderr}\n${declarations}`,
				).toBe(0)
			}
		} finally {
			rmSync(tempDir, { recursive: true, force: true })
		}

		// Verify createCommandClient accepts generated CommandPaths shape (type-only probe)
		type GeneratedLike = {
			readonly 'a.b': {
				readonly input: { readonly id: string }
				readonly output: number
				readonly errorReasons: never
			}
		}
		const probe = (stub: RpcStub<CommandGatewayRpc>) => createCommandClient<GeneratedLike>(stub)
		expect(typeof probe).toBe('function')
	})

	it('ranks exact segment matches above scattered CJK unigrams and indexes Unicode scripts (Kana, Hangul, Latin diacritics)', async () => {
		const multiDefs = definePluginCommands(catalogRef, {
			notes: {
				read: defineCommandSpec({
					description: 'Read a note',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
			misc: {
				log: defineCommandSpec({
					description: '记录一笔 read-only 日志',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'write' },
				}),
			},
			i18n: {
				kana: defineCommandSpec({
					description: 'ノートを読む (café 노트)',
					input: Type.Object({}),
					output: Type.Null(),
					annotations: { effect: 'read' },
				}),
			},
		})
		const gateway = await createCommandGateway(
			defineCommandApi({ notes: multiDefs.notes, misc: multiDefs.misc, i18n: multiDefs.i18n }),
			{ catalog: true },
		)
		const mixed = gateway.catalog.search({ query: 'read 笔记' })
		expect(mixed.items[0]?.path).toBe('notes.read')
		expect(gateway.catalog.search({ query: 'ノート' }).items.map((i) => i.path)).toEqual([
			'i18n.kana',
		])
		expect(gateway.catalog.search({ query: '노트' }).items.map((i) => i.path)).toEqual([
			'i18n.kana',
		])
		expect(gateway.catalog.search({ query: 'café' }).items.map((i) => i.path)).toEqual([
			'i18n.kana',
		])
	})
})
