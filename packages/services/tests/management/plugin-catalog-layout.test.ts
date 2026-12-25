import { CatalogLayout, management } from '@pluxel/services/management'
import { requireFs, requireHostDocuments } from '@pluxel/core/internal'
import {
	BasePlugin,
	Plugin,
	defineServiceRef,
	formatPluginDefinitionReference,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { createHost, plugin } from '@pluxel/host'
import {
	createServiceInternalTestHost,
	type ServiceInternalTestHost,
} from '@pluxel/services/internal/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { managementAccess } from '../../src/management/access'
import {
	readPluginCatalog,
	writePluginCatalogLayout,
} from '../../src/management/api/features/pluginCatalog/service.ts'
import { PluginCatalogLayoutService } from '../../src/management/services/management/PluginCatalogLayoutService.ts'
import {
	automaticCatalogGroups,
	catalogFamilies,
	type PluginCatalogLayoutEntry,
} from '../../src/management/services/management/catalog-groups.ts'

@Plugin({ displayName: 'Telegram Adapter', category: 'Channels' })
class TelegramAdapter extends BasePlugin {}

@Plugin({ displayName: 'QQ Adapter', category: 'Legacy' })
class QqAdapter extends BasePlugin {}

@Plugin({ displayName: 'Hub Core' })
class HubCore extends BasePlugin {}

@Plugin({ displayName: 'Relay Worker' })
class RelayWorker extends BasePlugin {
	constructor(readonly hub: HubCore) {
		super()
	}
}

const CatalogLayoutRef = defineServiceRef<CatalogLayout>()
const hosts: ServiceInternalTestHost[] = []
afterEach(async () => {
	vi.restoreAllMocks()
	await Promise.all(hosts.splice(0).map((host) => host.close()))
})
const definition = (name: string): PluginDefinitionAddress => ({
	entry: { kind: 'package-root', packageName: `@example/${name.toLowerCase()}` },
	exportName: name,
})
const node = (name: string, forkId?: string): PluginNodeAddress =>
	forkId === undefined
		? { definition: definition(name), variant: 'default' }
		: { definition: definition(name), variant: 'fork', forkId }
const entry = (
	name: string,
	requires: string[] = [],
	category?: string,
): PluginCatalogLayoutEntry => ({
	address: node(name),
	requires: requires.map(definition),
	...(category === undefined ? {} : { category }),
})
const ref = (name: string) => formatPluginDefinitionReference(definition(name))
const automatic = (entries: PluginCatalogLayoutEntry[]) =>
	automaticCatalogGroups(catalogFamilies(entries))
async function setup() {
	const host = await createServiceInternalTestHost({
		workbench: false,
		management: true,
	})
	hosts.push(host)
	return {
		host,
		layout: host.ctx.root.service(CatalogLayout),
		storage: requireHostDocuments(host.ctx, 'management'),
	}
}
const document = (
	groups: { id: string; name: string; plugins: string[] }[] = [],
	ungrouped: string[] = [],
) => ({ version: 1, groups, ungrouped })

describe('automatic dependency groups', () => {
	it('keeps empty catalogs and unrelated single-package plugins flat, including fork families', () => {
		expect(automatic([])).toEqual([])
		expect(automatic([entry('A'), entry('B'), { address: node('A', 'east') }])).toEqual([])
	})
	it('groups a business entry with its exclusive dependencies across package boundaries', () => {
		const entries = [
			entry('Reports', ['Documents']),
			entry('Documents', ['Storage']),
			entry('Storage'),
			entry('Unrelated'),
		]
		const groups = automatic(entries)
		expect(groups).toHaveLength(1)
		expect(groups[0]).toMatchObject({
			name: 'Reports',
			basis: { kind: 'dependency', definition: definition('Reports') },
		})
		expect(groups[0]!.nodes).toHaveLength(3)
		expect(automatic(entries.toReversed())).toEqual(groups)
	})
	it('keeps shared infrastructure out of separate business groups and propagates sharing transitively', () => {
		const groups = automatic([
			entry('Reports', ['Documents', 'Auth']),
			entry('Documents'),
			entry('Research', ['Dataset', 'Auth']),
			entry('Dataset'),
			entry('Auth', ['Database']),
			entry('Database'),
		])
		expect(
			groups.map((group) => [
				group.name,
				group.nodes.map((address) => address.definition.exportName),
			]),
		).toEqual([
			['Reports', ['Documents', 'Reports']],
			['Research', ['Dataset', 'Research']],
			['共享依赖', ['Auth', 'Database']],
		])
	})
	it('does not classify a diamond inside one business as shared', () => {
		expect(
			automatic([entry('App', ['A', 'B']), entry('A', ['DB']), entry('B', ['DB']), entry('DB')]),
		).toMatchObject([{ name: 'App', nodes: expect.any(Array) }])
	})
	it('uses all declared providers without consulting running selections, and ignores missing dependencies', () => {
		const groups = automatic([
			entry('App', ['Role', 'Absent']),
			{ ...entry('First'), provides: definition('Role') },
			{ ...entry('Second'), provides: definition('Role') },
		])
		expect(groups).toHaveLength(1)
		expect(groups[0]!.nodes).toHaveLength(3)
	})
	it('condenses cycles deterministically and handles long chains without recursion', () => {
		const cycle = [entry('A', ['B']), entry('B', ['A'])]
		expect(automatic(cycle)).toEqual(automatic(cycle.toReversed()))
		expect(automatic(cycle)[0]!.nodes).toHaveLength(2)
		const chain = Array.from({ length: 6000 }, (_, i) =>
			entry(`P${i}`, i < 5999 ? [`P${i + 1}`] : []),
		)
		expect(automatic(chain)[0]!.nodes).toHaveLength(6000)
	})
	it('rejects duplicate nodes and inconsistent family declarations', () => {
		expect(() => automatic([entry('A'), entry('A')])).toThrow('duplicate Plugin node')
		expect(() =>
			automatic([entry('A'), { address: node('A', 'fork'), requires: [definition('B')] }]),
		).toThrow('inconsistent facts')
		expect(() =>
			automatic([entry('A', [], 'Alpha'), { address: node('A', 'fork'), category: 'Beta' }]),
		).toThrow('inconsistent facts')
	})

	it('groups declared categories (including singletons) ahead of dependency and shared sections', () => {
		const groups = automatic([
			entry('Solo', [], 'Solo / Ops'),
			entry('Telegram', ['SharedDb'], 'Channels'),
			entry('QQ', [], 'Channels'),
			entry('Reports', ['Documents', 'SharedDb']),
			entry('Documents'),
			entry('Research', ['Dataset', 'SharedDb']),
			entry('Dataset'),
			entry('SharedDb', ['Storage']),
			entry('Storage'),
		])
		expect(
			groups.map((group) => ({
				sectionId: group.sectionId,
				name: group.name,
				basis: group.basis,
				nodes: group.nodes.map((address) => address.definition.exportName),
			})),
		).toEqual([
			{
				sectionId: 'category:Channels',
				name: 'Channels',
				basis: { kind: 'category', category: 'Channels' },
				nodes: ['QQ', 'Telegram'],
			},
			{
				sectionId: 'category:Solo%20%2F%20Ops',
				name: 'Solo / Ops',
				basis: { kind: 'category', category: 'Solo / Ops' },
				nodes: ['Solo'],
			},
			{
				sectionId: `auto:${ref('Reports')}`,
				name: 'Reports',
				basis: { kind: 'dependency', definition: definition('Reports') },
				nodes: ['Documents', 'Reports'],
			},
			{
				sectionId: `auto:${ref('Research')}`,
				name: 'Research',
				basis: { kind: 'dependency', definition: definition('Research') },
				nodes: ['Dataset', 'Research'],
			},
			{
				sectionId: 'auto:shared',
				name: '共享依赖',
				basis: { kind: 'shared' },
				nodes: ['SharedDb', 'Storage'],
			},
		])
	})
})

describe('editable group document', () => {
	it('does not allocate management or write defaults just to read a catalog', async () => {
		const disabled = await createServiceInternalTestHost({ workbench: false })
		hosts.push(disabled)
		expect(disabled.ctx.root.service(CatalogLayoutRef)).toBeUndefined()
		const { layout, storage } = await setup()
		expect(await layout.listSections([entry('A', ['B']), entry('B')])).toHaveLength(1)
		expect(await storage.getText('plugin-groups.json')).toBeUndefined()
	})
	it('reads human-editable groups live, honors ungrouped, and automatically groups unspecified plugins', async () => {
		const { layout, storage } = await setup()
		const entries = [entry('A'), entry('B'), entry('C', ['D']), entry('D')]
		await storage.put(
			'plugin-groups.json',
			JSON.stringify(document([{ id: 'business', name: '业务', plugins: [ref('B'), ref('A')] }])),
		)
		expect(await layout.listSections(entries)).toMatchObject([
			{ name: '业务', nodes: [node('B'), node('A')] },
			{ name: 'C' },
		])
		await storage.put('plugin-groups.json', JSON.stringify(document([], [ref('C')])))
		expect(await layout.listSections(entries)).toEqual([])
		await storage.put('plugin-groups.json', JSON.stringify(document()))
		expect(await layout.listSections(entries)).toMatchObject([{ name: 'C' }])
	})
	it('persists explicit groups and orders as formatted references and round-trips', async () => {
		const { host, layout, storage } = await setup()
		const entries = [entry('A'), entry('B'), entry('C')]
		const saved = await layout.updateSections(
			[{ sectionId: 'manual:business', name: '业务', nodes: [node('B'), node('A')] }],
			entries,
		)
		expect(JSON.parse((await storage.getText('plugin-groups.json'))!)).toEqual(
			document([{ id: 'business', name: '业务', plugins: [ref('B'), ref('A')] }], [ref('C')]),
		)
		expect((await storage.getText('plugin-groups.json'))!).toContain('\n  "version"')
		expect(await new PluginCatalogLayoutService(host.ctx).listSections(entries)).toEqual(saved)
	})
	it('pins auto groups when saved, preserves manual names on catalog changes, and resets explicitly', async () => {
		const { layout } = await setup()
		const entries = [entry('A', ['B']), entry('B')]
		const auto = await layout.listSections(entries)
		const saved = await layout.updateSections(
			auto.map((group) => ({ ...group, name: '业务' })),
			entries,
		)
		expect(saved[0]).toMatchObject({ name: '业务', basis: { kind: 'manual' } })
		expect(await layout.listSections([entry('B')])).toMatchObject([
			{ name: '业务', nodes: [node('B')] },
		])
		expect(await layout.updateSections(null, entries)).toEqual(auto)
	})
	it('keeps absent references dormant and preserves them across edits to a surviving group', async () => {
		const { layout, storage } = await setup()
		await storage.put(
			'plugin-groups.json',
			JSON.stringify(document([{ id: 'one', name: 'One', plugins: [ref('Absent'), ref('A')] }])),
		)
		const groups = await layout.listSections([entry('A')])
		expect(groups[0]!.nodes).toEqual([node('A')])
		await layout.updateSections(groups, [entry('A')])
		const restored = await layout.listSections([entry('A'), entry('Absent')])
		expect(restored[0]!.nodes).toEqual([node('A'), node('Absent')])
	})
	it('applies membership to future forks and rejects partial or split families', async () => {
		const { layout } = await setup()
		const entries = [entry('A'), { address: node('A', 'east') }]
		await layout.updateSections(
			[{ sectionId: 'manual:one', name: 'One', nodes: entries.map((item) => item.address) }],
			entries,
		)
		const withFork = await layout.listSections([...entries, { address: node('A', 'west') }])
		expect(withFork[0]!.nodes).toHaveLength(3)
		await expect(
			layout.updateSections([{ sectionId: 'one', name: 'One', nodes: [node('A')] }], entries),
		).rejects.toThrow('fork variants')
		await expect(
			layout.updateSections(
				[
					{ sectionId: 'one', name: 'One', nodes: [node('A')] },
					{ sectionId: 'two', name: 'Two', nodes: [node('A', 'east')] },
				],
				entries,
			),
		).rejects.toThrow('fork variants')
	})
	it('rejects malformed file edits without overwriting them and recovers after repair', async () => {
		const { layout, storage } = await setup()
		for (const bad of [
			{ version: 2, groups: [], ungrouped: [] },
			document([{ id: 'x', name: 'X', plugins: [ref('A')] }], [ref('A')]),
			document([{ id: 'x', name: 'X', plugins: ['not a reference'] }]),
		]) {
			const content = JSON.stringify(bad)
			await storage.put('plugin-groups.json', content)
			await expect(layout.listSections([entry('A')])).rejects.toThrow(
				/version|duplicate|reference/i,
			)
			expect(await storage.getText('plugin-groups.json')).toBe(content)
		}
		await storage.put('plugin-groups.json', JSON.stringify(document()))
		expect(await layout.listSections([entry('A')])).toEqual([])
	})
	it('does not publish failed writes and serializes queued mutations', async () => {
		const { host, layout } = await setup()
		const entries = [entry('A')]
		await layout.updateSections(
			[{ sectionId: 'manual:one', name: 'One', nodes: [node('A')] }],
			entries,
		)
		const manager = requireFs(host.ctx)
		const documents = requireHostDocuments(host.ctx, 'management')
		const cause = new Error('disk full')
		vi.spyOn(manager, 'open').mockReturnValue({
			getText: (key) => documents.getText(key),
			stat: (key) => documents.stat(key),
			put: async () => {
				throw cause
			},
		})
		const failing = new PluginCatalogLayoutService(host.ctx)
		await expect(failing.updateSections([], entries)).rejects.toMatchObject({
			name: 'PluginCatalogLayoutPersistenceError',
			cause,
		})
		expect(await failing.listSections(entries)).toMatchObject([{ name: 'One' }])
		await Promise.all([
			layout.updateSections(
				[{ sectionId: 'manual:one', name: 'First', nodes: [node('A')] }],
				entries,
			),
			layout.updateSections(
				[{ sectionId: 'manual:one', name: 'Second', nodes: [node('A')] }],
				entries,
			),
		])
		expect(await layout.listSections(entries)).toMatchObject([{ name: 'Second' }])
	})

	it('gives manual groups and ungrouped entries precedence over declared category and restores category on reset', async () => {
		const { layout, storage } = await setup()
		const entries = [
			entry('Telegram', [], 'Channels'),
			entry('QQ', [], 'Channels'),
			entry('Solo', [], 'Tools'),
		]

		const defaults = await layout.listSections(entries)
		expect(defaults).toMatchObject([
			{
				sectionId: 'category:Channels',
				name: 'Channels',
				basis: { kind: 'category', category: 'Channels' },
			},
			{
				sectionId: 'category:Tools',
				name: 'Tools',
				basis: { kind: 'category', category: 'Tools' },
			},
		])

		// Manual group overrides declared category; ungrouped overrides declared category.
		await storage.put(
			'plugin-groups.json',
			JSON.stringify(
				document([{ id: 'custom', name: 'Custom', plugins: [ref('Telegram')] }], [ref('Solo')]),
			),
		)
		expect(await layout.listSections(entries)).toMatchObject([
			{
				sectionId: 'manual:custom',
				name: 'Custom',
				basis: { kind: 'manual' },
				nodes: [node('Telegram')],
			},
			{
				sectionId: 'category:Channels',
				name: 'Channels',
				basis: { kind: 'category', category: 'Channels' },
				nodes: [node('QQ')],
			},
		])

		// Saving surviving category sections pins them as manual groups.
		const saved = await layout.updateSections(
			defaults.map((section) =>
				section.sectionId === 'category:Channels' ? { ...section, name: 'Messaging' } : section,
			),
			entries,
		)
		expect(saved).toMatchObject([
			{ name: 'Messaging', basis: { kind: 'manual' } },
			{ name: 'Tools', basis: { kind: 'manual' } },
		])

		// Resetting (sections: null) clears plugin-groups.json and restores declared categories.
		const reset = await layout.updateSections(null, entries)
		expect(reset).toEqual(defaults)
	})

	it('flows @Plugin({ category }) and Host plugin({ category }) overrides through readPluginCatalog and reset', async () => {
		await using host = await createHost({
			document: 'session',
			services: [managementAccess(), management()],
			plugins: [TelegramAdapter, plugin(QqAdapter, { category: 'Channels' }), HubCore, RelayWorker],
		})
		await host.start()

		const initial = await readPluginCatalog(host.ctx)
		expect(
			initial.plugins.find((item) => item.rootExportName === 'TelegramAdapter')?.category,
		).toBe('Channels')
		expect(initial.plugins.find((item) => item.rootExportName === 'QqAdapter')?.category).toBe(
			'Channels',
		)
		expect(
			initial.plugins.find((item) => item.rootExportName === 'HubCore')?.category,
		).toBeUndefined()
		expect(initial.sections).toMatchObject([
			{
				sectionId: 'category:Channels',
				name: 'Channels',
				basis: { kind: 'category', category: 'Channels' },
				nodes: expect.arrayContaining([TelegramAdapter.nodeAddress(), QqAdapter.nodeAddress()]),
			},
			{
				name: 'Relay Worker',
				basis: { kind: 'dependency', definition: RelayWorker.definitionAddress() },
			},
		])

		// User manual edit overrides category; ungrouped QqAdapter stays out of Channels.
		const manual = await writePluginCatalogLayout(host.ctx, {
			sections: [
				{
					sectionId: 'manual:ops',
					name: 'Operations',
					nodes: [TelegramAdapter.nodeAddress()],
				},
			],
		})
		expect(manual).toMatchObject([
			{
				sectionId: 'manual:ops',
				name: 'Operations',
				basis: { kind: 'manual' },
				nodes: [TelegramAdapter.nodeAddress()],
			},
		])

		// Reset restores declared & Host-overridden categories.
		const restored = await writePluginCatalogLayout(host.ctx, { sections: null })
		expect(restored).toEqual(initial.sections)
	})
})
