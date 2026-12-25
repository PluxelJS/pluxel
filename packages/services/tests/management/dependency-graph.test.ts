import {
	BasePlugin,
	definePluginRef,
	parsePluginNodeAddress,
	pluginNodeAddressEqual,
	Plugin,
	type PluginInit,
} from '@pluxel/core'
import { plugin, createHost } from '@pluxel/host'
import { requirePluginHostCoordinator } from '@pluxel/host/internal'
import { projectPluginDependencyGraph } from '../../src/management/api/usecases/pluginDependencyGraph'
import { RpcStub } from 'capnweb'
import { expect, it } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { createRuntimeManagementClient } from '../../src/management/client'
import { management } from '@pluxel/services/management'
import { createHostManagementTarget } from '@pluxel/services/management/endpoint'

abstract class Journal extends BasePlugin {}

@Plugin({ provides: Journal })
class LocalJournal extends Journal {}

@Plugin()
class JournalReader extends BasePlugin {
	constructor(
		readonly journal: Journal,
		readonly local: LocalJournal,
	) {
		super()
	}
}

const LocalJournalRef = definePluginRef<LocalJournal>()

@Plugin()
class HybridJournalReader extends BasePlugin {
	constructor(readonly journal: Journal) {
		super()
	}

	override init(setup: PluginInit) {
		setup.optional(LocalJournalRef)
	}
}

@Plugin()
class ReceiptWriter extends BasePlugin {}

@Plugin()
class AuditTrail extends BasePlugin {
	static readonly forkable = true
}

const Audit = definePluginRef<AuditTrail>()

@Plugin()
class AuditReader extends BasePlugin {
	constructor(readonly selected: AuditTrail) {
		super()
	}

	override init(setup: PluginInit) {
		setup.optional(Audit)
	}
}

@Plugin()
class Checkout extends BasePlugin {
	static readonly forkable = true
	constructor(
		readonly journal: Journal,
		readonly receipts: ReceiptWriter,
	) {
		super()
	}

	override init(setup: PluginInit) {
		setup.optional(Audit)
	}
}

@Plugin({ provides: Journal })
class RecursiveJournal extends Journal {
	constructor(readonly checkout: Checkout) {
		super()
	}
}

const consumer = parsePluginNodeAddress(Checkout.nodeAddress())
const provider = parsePluginNodeAddress(LocalJournal.nodeAddress())
const requirement = Journal.definitionAddress()
const start = { address: consumer, command: 'start' } as const

it('shows declared edges before startup and effective edges only for the active graph', async () => {
	await using host = await createHost({
		plugins: [plugin(LocalJournal), plugin(ReceiptWriter), plugin(Checkout)],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	const target = createHostManagementTarget(host.ctx)
	using remote = new RpcStub(target)
	const client = createRuntimeManagementClient(remote)
	const dormant = Checkout.fork('preview').nodeAddress()
	await client.forks.ensure({ fork: dormant })
	const declared = await client.dependencies.graph()
	expect(declared.edges).toContainEqual({
		consumer,
		requirement,
		mode: 'required',
		resolution: { state: 'unresolved' },
		effective: false,
	})
	const journalChoice = async () => {
		const result = await client.dependencies.inspectConsumerRequirements(consumer)
		if (result.ok === false) throw new Error(result.error)
		return result.items.find((item) => item.kind === 'abstract')
	}
	expect(await journalChoice()).toMatchObject({ requirement, inheritedProvider: null })

	expect(await client.plugins.applyLifecycleCommands([start])).toMatchObject({ ok: true })
	const active = await client.dependencies.graph()
	expect(await journalChoice()).toMatchObject({ requirement, inheritedProvider: provider })
	// A local caller bypasses RPC serialization and must not be able to mutate the applied graph.
	const localGraph = await target.pluginDependencyGraphDto()
	const entry = localGraph.nodes.find((node) =>
		pluginNodeAddressEqual(node.status.address, consumer),
	)!
	const catalog = await client.catalog.snapshot()
	expect(catalog.plugins).toContainEqual(entry.status)
	expect(await client.plugins.status(consumer)).toEqual({ ok: true, value: entry.status })
	for (const field of [
		entry.status,
		entry.status.address,
		entry.status.address.definition,
		entry.status.issues,
		entry.status.label,
		entry.status.execution,
	]) {
		expect(Object.isFrozen(field)).toBe(true)
	}
	const local = await target.inspectPluginConsumerRequirementsDto(consumer)
	if (local.ok === false) throw new Error(local.error)
	const inherited = local.items.find((item) => item.kind === 'abstract')?.inheritedProvider
	expect(inherited).toEqual(provider)
	expect(Object.isFrozen(inherited)).toBe(true)
	expect(Object.isFrozen(inherited?.definition)).toBe(true)
	expect(await client.dependencies.inspectProviderPolicy(provider)).toMatchObject({
		ok: true,
		value: { defaultProvider: null, policyOwnerIsDefault: false },
	})
	const effectiveEdges = active.edges.filter(({ effective }) => effective)
	expect(effectiveEdges).toEqual(
		expect.arrayContaining([
			{
				consumer,
				requirement,
				mode: 'required',
				resolution: { state: 'resolved', via: 'provider-default', provider },
				effective: true,
			},
			{
				consumer,
				requirement: ReceiptWriter.definitionAddress(),
				mode: 'required',
				resolution: {
					state: 'resolved',
					via: 'direct',
					provider: parsePluginNodeAddress(ReceiptWriter.nodeAddress()),
				},
				effective: true,
			},
		]),
	)
	expect(effectiveEdges).toHaveLength(2)
	expect(active.edges).toContainEqual(
		expect.objectContaining({
			consumer,
			requirement: AuditTrail.definitionAddress(),
			mode: 'optional',
			effective: false,
		}),
	)
	expect(active.edges).toContainEqual(
		expect.objectContaining({
			consumer: parsePluginNodeAddress(dormant),
			requirement,
			effective: false,
		}),
	)
})

it('keeps the optional default when the same required dependency is bound to a fork', async () => {
	await using host = await createHost({
		plugins: [
			plugin(AuditTrail, { autoStart: true }),
			AuditTrail.fork('east'),
			plugin(AuditReader, { autoStart: true }),
		],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	const target = createHostManagementTarget(host.ctx)
	using remote = new RpcStub(target)
	const client = createRuntimeManagementClient(remote)
	const binding = {
		consumer: parsePluginNodeAddress(AuditReader.nodeAddress()),
		requirement: AuditTrail.definitionAddress(),
	}
	const primary = parsePluginNodeAddress(AuditTrail.nodeAddress())
	const east = parsePluginNodeAddress(AuditTrail.fork('east').nodeAddress())
	const before = await client.dependencies.graph()
	expect(before.edges).toMatchObject([
		{ mode: 'required', resolution: { provider: primary }, effective: true },
	])
	const bind = (next: typeof east | null) =>
		client.dependencies.setConsumerOverride({ ...binding, provider: next })
	expect(await bind(east)).toMatchObject({ ok: true })
	const split = await target.pluginDependencyGraphDto()
	expect(split.edges).toEqual([
		{
			...binding,
			mode: 'required',
			effective: true,
			resolution: { state: 'resolved', via: 'dependency-override', provider: east },
		},
		{
			...binding,
			mode: 'optional',
			effective: true,
			resolution: { state: 'resolved', via: 'direct', provider: primary },
		},
	])
	expect(await client.dependencies.graph()).toEqual(split)
	await host.stopNode(primary)
	const stopped = await client.dependencies.graph()
	expect(stopped.edges).toMatchObject([
		{ mode: 'required', effective: true },
		{ mode: 'optional', effective: false },
	])
	await host.startNode(primary)
	expect(await bind(primary)).toMatchObject({ ok: true })
	const reunited = await client.dependencies.graph()
	expect(reunited.edges).toMatchObject([
		{ mode: 'required', resolution: { via: 'dependency-override', provider: primary } },
	])
	expect(await bind(null)).toMatchObject({ ok: true })
	const restored = await client.dependencies.graph()
	expect(restored.edges).toEqual(before.edges)
})

it('projects two requirements backed by one Core link and rejects unaccounted Core links', async () => {
	await using host = await createHost({
		plugins: [plugin(LocalJournal), plugin(JournalReader, { autoStart: true })],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	await requirePluginHostCoordinator(host.ctx).readCommitted((view) => {
		const { edges } = projectPluginDependencyGraph(host.ctx, view)
		expect(edges).toHaveLength(2)
		for (const edge of edges)
			expect(edge).toMatchObject({ effective: true, resolution: { provider } })
		const extra = {
			consumer: provider,
			provider: parsePluginNodeAddress(JournalReader.nodeAddress()),
		}
		const adjacency = view.readCommittedDependencyAdjacency()
		const project = (coreAdjacency: typeof adjacency) =>
			projectPluginDependencyGraph(host.ctx, {
				...view,
				readCommittedDependencyAdjacency: () => coreAdjacency,
			})
		for (const mode of ['required', 'optional'] as const) {
			const coreAdjacency = { ...adjacency, [mode]: [...adjacency[mode], extra] }
			expect(() => project(coreAdjacency)).toThrow(`projected ${mode} adjacency diverged`)
		}
		const coreAdjacency = { ...adjacency, nodes: [provider, provider] }
		expect(() => project(coreAdjacency)).toThrow(/node membership diverged/)
	})
})

it('keeps an abstract requirement identifiable after its last provider leaves the catalog', async () => {
	await using host = await createHost({
		plugins: [],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	await host.updateCatalog([LocalJournal, ReceiptWriter, Checkout])
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	await host.updateCatalog([ReceiptWriter, Checkout])
	expect(await client.dependencies.inspectConsumerRequirements(consumer)).toMatchObject({
		ok: true,
		items: expect.arrayContaining([
			expect.objectContaining({
				requirement,
				kind: 'abstract',
				options: [],
				inheritedProvider: null,
			}),
		]),
	})
	expect(
		await client.dependencies.setProviderPolicyDefault({ policyOwner: provider, provider: null }),
	).toMatchObject({ ok: false, code: 'provider_policy_unavailable', state: 'unchanged' })
})

it('rejects a dependency cycle and keeps both the saved policy and the committed graph', async () => {
	await using host = await createHost({
		plugins: [
			plugin(LocalJournal),
			plugin(ReceiptWriter),
			plugin(Checkout),
			plugin(RecursiveJournal),
		],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	expect(
		await client.dependencies.setConsumerOverride({ consumer, requirement, provider }),
	).toMatchObject({
		ok: true,
	})
	expect(await client.plugins.applyLifecycleCommands([start])).toMatchObject({ ok: true })
	const before = await client.dependencies.graph()
	const policy = await client.policy.get()
	expect(
		await client.dependencies.setConsumerOverride({
			consumer,
			requirement,
			provider: RecursiveJournal.nodeAddress(),
		}),
	).toMatchObject({ ok: false, code: 'graph_rejected', state: 'unchanged' })
	expect(await client.policy.get()).toEqual(policy)
	expect(await client.dependencies.graph()).toEqual(before)
})

it('keeps an optional concrete edge effective when an abstract required dependency is overridden to the same provider', async () => {
	await using host = await createHost({
		plugins: [
			plugin(LocalJournal, { autoStart: true }),
			plugin(HybridJournalReader, { autoStart: true }),
		],
		document: 'session',
		services: [managementAccess(), management()],
	})
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	const reader = parsePluginNodeAddress(HybridJournalReader.nodeAddress())
	const before = await client.dependencies.graph()
	expect(before.edges).toEqual(
		expect.arrayContaining([
			{
				consumer: reader,
				requirement,
				mode: 'required',
				resolution: { state: 'resolved', via: 'provider-default', provider },
				effective: true,
			},
			{
				consumer: reader,
				requirement: LocalJournal.definitionAddress(),
				mode: 'optional',
				resolution: { state: 'resolved', via: 'direct', provider },
				effective: true,
			},
		]),
	)

	expect(
		await client.dependencies.setConsumerOverride({ consumer: reader, requirement, provider }),
	).toMatchObject({ ok: true })
	const after = await client.dependencies.graph()
	expect(after.edges).toEqual(
		expect.arrayContaining([
			{
				consumer: reader,
				requirement,
				mode: 'required',
				resolution: { state: 'resolved', via: 'dependency-override', provider },
				effective: true,
			},
			{
				consumer: reader,
				requirement: LocalJournal.definitionAddress(),
				mode: 'optional',
				resolution: { state: 'resolved', via: 'direct', provider },
				effective: true,
			},
		]),
	)
})
