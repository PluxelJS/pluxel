import { candidate, memoryStateStore, state } from './coordinator-fixture'
import {
	pluginDefinitionIndexKey,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import {
	applyHostPolicyMutation,
	catalogTransitionRejections,
	createPluginCatalogSnapshot,
	hostGraphPolicyEqual,
	reconcilePluginGraph,
	PluginHostCoordinator,
	hostGraphPolicyPatch,
	validateHostPolicyChange,
	type CorePluginGraphDriver,
} from '@pluxel/host/internal'
import { describe, expect, it, vi } from 'vitest'

const definition = (name: string): PluginDefinitionAddress => ({
	entry: { kind: 'package-root', packageName: `@test/${name.toLowerCase()}` },
	exportName: `${name}Plugin`,
})

function node(address: PluginDefinitionAddress, forkId: string): PluginForkNodeAddress
function node(address: PluginDefinitionAddress): PluginNodeAddress
function node(address: PluginDefinitionAddress, forkId?: string): PluginNodeAddress {
	return forkId
		? { definition: address, variant: 'fork', forkId }
		: { definition: address, variant: 'default' }
}

describe('Host Plugin reconciliation', () => {
	it('honors operation order across batch boundaries including clear and reassign', () => {
		const token = definition('Token')
		const backend = definition('Backend')
		const client = definition('Consumer')
		const cache = definition('Cache')
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(backend, { provides: token, forkable: true }) },
			{ candidate: candidate(cache) },
			{ candidate: candidate(client, { requires: [token, cache] }) },
		])
		const consumer = node(client)
		const east = node(backend, 'east')
		const west = node(backend, 'west')
		const initial = state({
			autoStart: [consumer],
			forks: [east],
			dependencyOverrides: [
				{ consumer, requirement: token, provider: east },
				{ consumer, requirement: cache, provider: node(cache) },
			],
		})
		const patch = hostGraphPolicyPatch(
			{ type: 'set-auto-start', node: consumer, autoStart: false },
			{ type: 'ensure-fork', node: west },
			{ type: 'set-provider-default', token, provider: node(backend) },
			{ type: 'set-dependency-override', consumer, requirement: token, provider: west },
			{ type: 'set-auto-start', node: consumer, autoStart: true },
			{ type: 'remove-node-policy', node: node(client) },
			{ type: 'remove-fork', node: east },
			{ type: 'set-dependency-override', consumer, requirement: token, provider: west },
			{ type: 'set-dependency-override', consumer, requirement: token, provider: null },
			{ type: 'set-dependency-override', consumer, requirement: token, provider: west },
			{ type: 'set-provider-default', token, provider: null },
			{ type: 'set-auto-start', node: consumer, autoStart: true },
		)
		expect(() =>
			applyHostPolicyMutation(
				catalog,
				initial,
				hostGraphPolicyPatch({ type: 'remove-fork', node: east }, ...patch.operations),
			),
		).toThrow(expect.objectContaining({ code: 'fork_referenced' }))
		const admitted = applyHostPolicyMutation(catalog, initial, patch)
		expect(admitted).toEqual({
			autoStart: [consumer],
			forks: [west],
			providerDefaults: [],
			dependencyOverrides: [{ consumer, requirement: token, provider: west }],
		})
		for (let split = 0; split <= patch.operations.length; split++) {
			const prefix = { operations: patch.operations.slice(0, split) }
			const suffix = { operations: patch.operations.slice(split) }
			const partial = applyHostPolicyMutation(catalog, initial, prefix)
			const completed = applyHostPolicyMutation(catalog, partial, suffix)
			expect(completed).toEqual(admitted)
			expect(hostGraphPolicyEqual(completed, admitted)).toBe(true)
		}
		expect(hostGraphPolicyEqual(initial, admitted)).toBe(false)
		expect(() => validateHostPolicyChange(catalog, initial, admitted)).not.toThrow()
		expect(() => validateHostPolicyChange(catalog, initial, { ...admitted, forks: [] })).toThrow(
			/provider is unavailable/i,
		)
	})

	it('captures mutable inputs even inside frozen arrays and preserves prior snapshots', () => {
		const entry = { kind: 'package-root' as const, packageName: '@test/from-disk' }
		const provider = node({ entry, exportName: 'Provider' })
		const consumer = node(definition('Consumer'))
		const before = state({ autoStart: [provider] })
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(provider.definition) },
			{ candidate: candidate(consumer.definition, { requires: [provider.definition] }) },
		])
		const after = applyHostPolicyMutation(
			catalog,
			before,
			hostGraphPolicyPatch({
				type: 'set-dependency-override',
				consumer,
				requirement: provider.definition,
				provider,
			}),
		)
		entry.packageName = '@test/changed'
		const removed = applyHostPolicyMutation(
			catalog,
			after,
			hostGraphPolicyPatch({
				type: 'remove-node-policy',
				node: consumer,
			}),
		)
		expect(removed.autoStart).toBe(after.autoStart)
		expect(removed.autoStart[0]!.definition.entry).toMatchObject({ packageName: '@test/from-disk' })
		expect(removed.dependencyOverrides).toEqual([])
		expect(after.dependencyOverrides[0]!.provider).toEqual(removed.autoStart[0])
		expect(Object.isFrozen(after.dependencyOverrides[0])).toBe(true)
		expect(Object.isFrozen(removed.autoStart[0]!.definition.entry)).toBe(true)
	})

	it('blocks an incompatible selected provider without making it desired or materializing it', () => {
		const Requirement = definition('SelectedRequirement')
		const IncompatibleProvider = definition('SelectedIncompatibleProvider')
		const Consumer = definition('SelectedConsumer')
		const provider = node(IncompatibleProvider)
		const consumer = node(Consumer)
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(IncompatibleProvider) },
			{ candidate: candidate(Consumer, { requires: [Requirement] }) },
		])
		const plan = reconcilePluginGraph({
			catalog,
			graphPolicy: state({
				autoStart: [consumer],
				dependencyOverrides: [
					{
						consumer: consumer,
						requirement: Requirement,
						provider: provider,
					},
				],
			}),
			policyRevision: 1,
		})

		expect(plan.blocked.map((issue) => issue.kind)).toContain('provider_incompatible')
		expect(plan.applied.nodes.has(pluginNodeIndexKey(consumer))).toBe(false)
		expect(plan.desiredControl.has(pluginNodeIndexKey(provider))).toBe(false)
		expect(plan.applied.nodes.has(pluginNodeIndexKey(provider))).toBe(false)
		expect(
			plan.coreOperations.some(
				(operation) =>
					operation.type === 'materialize-node' &&
					pluginNodeAddressEqual(operation.address, provider),
			),
		).toBe(false)
	})

	it('rebinds a default and an override once each before withdrawing the old provider', () => {
		const token = definition('Mailbox')
		const old = definition('East')
		const next = definition('West')
		const client = definition('Client')
		const consumer = node(client)
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(old, { provides: token }) },
			{ candidate: candidate(next, { provides: token }) },
			{ candidate: candidate(client, { requires: [token] }) },
		])
		const policy = (provider: PluginNodeAddress) =>
			state({
				autoStart: [consumer, node(next)],
				providerDefaults: [{ token, provider }],
				dependencyOverrides: [{ consumer, requirement: token, provider }],
			})
		const before = reconcilePluginGraph({
			catalog,
			policyRevision: 1,
			graphPolicy: policy(node(old)),
		})
		const after = reconcilePluginGraph({
			catalog,
			policyRevision: 2,
			graphPolicy: policy(node(next)),
			applied: before.applied,
		})
		expect(after.coreOperations).toEqual([
			{ type: 'set-dependency-override', consumer, requirement: token, provider: node(next) },
			{ type: 'set-provider-default', token, provider: node(next) },
			{ type: 'dematerialize-node', address: node(old) },
		])
	})

	it('sends only the changed definition when a retained consumer uses a new provider generation', () => {
		const provider = definition('Provider')
		const consumer = definition('Consumer')
		const client = candidate(consumer, { requires: [provider] })
		const graphPolicy = state({ autoStart: [node(consumer)] })
		const previous = reconcilePluginGraph({
			catalog: createPluginCatalogSnapshot(1, [
				{ candidate: candidate(provider) },
				{ candidate: client },
			]),
			graphPolicy,
			policyRevision: 1,
		})
		const replacement = candidate(provider)
		const next = reconcilePluginGraph({
			catalog: createPluginCatalogSnapshot(2, [{ candidate: replacement }, { candidate: client }]),
			graphPolicy,
			policyRevision: 1,
			applied: previous.applied,
		})
		expect(next.coreOperations).toEqual([
			{ type: 'replace-definition', address: provider, candidate: replacement },
		])
	})

	it('does not materialize a stopped durable fork', () => {
		const Provider = definition('Provider')
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Provider, { forkable: true }) },
		])
		const plan = reconcilePluginGraph({
			catalog,
			graphPolicy: state({ forks: [{ definition: Provider, variant: 'fork', forkId: 'cold' }] }),
			policyRevision: 1,
		})

		expect(plan.coreOperations).toEqual([])
		expect(plan.applied.nodes.size).toBe(0)
	})

	it('reports a saved fork as blocked on cold boot if its implementation is no longer forkable', () => {
		const provider = definition('Archive')
		const fork = node(provider, 'east')
		const plan = reconcilePluginGraph({
			catalog: createPluginCatalogSnapshot(1, [{ candidate: candidate(provider) }]),
			graphPolicy: state({ forks: [fork], autoStart: [fork] }),
			policyRevision: 1,
		})
		expect(plan.blocked.map((issue) => issue.kind)).toContain('fork_not_allowed')
		expect(plan.applied.nodes.has(pluginNodeIndexKey(fork))).toBe(false)
	})

	it.each(['optional', 'attachments'] as const)(
		'rejects %s targeting an abstract provider role',
		(mode) => {
			const Token = definition('Token')
			const Provider = definition('Provider')
			const Consumer = definition('Consumer')

			expect(() =>
				createPluginCatalogSnapshot(1, [
					{ candidate: candidate(Consumer, { [mode]: [Token] }) },
					{ candidate: candidate(Provider, { provides: Token }) },
				]),
			).toThrow(/optional Plugin dependency.+cannot bind through an abstract provider role/)
			expect(() =>
				createPluginCatalogSnapshot(1, [{ candidate: candidate(Consumer, { [mode]: [Token] }) }]),
			).not.toThrow()
		},
	)

	it('rejects abstract-provider contraction even when the explicit provider is stopped', () => {
		const Token = definition('Token')
		const Provider = definition('Provider')
		const Consumer = definition('Consumer')
		const previous = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Provider, { provides: Token }) },
			{ candidate: candidate(Consumer, { requires: [Token] }) },
		])
		const next = createPluginCatalogSnapshot(2, [
			{ candidate: candidate(Provider) },
			{ candidate: previous.byDefinition.get(pluginDefinitionIndexKey(Consumer))!.candidate },
		])
		const plan = reconcilePluginGraph({
			catalog: next,
			graphPolicy: state({
				autoStart: [node(Consumer)],
				providerDefaults: [{ token: Token, provider: node(Provider) }],
			}),
			policyRevision: 1,
		})

		expect(plan.blocked.map((issue) => issue.kind)).toContain('provider_default_requires_abstract')
		expect(
			catalogTransitionRejections({ previous, next, plan }).map((issue) => issue.kind),
		).toContain('provider_default_requires_abstract')
	})

	it('rejects stopped explicit fork contraction before reporting availability', () => {
		const Provider = definition('Provider')
		const Consumer = definition('Consumer')
		const fork = node(Provider, 'cold')
		const consumer = node(Consumer)
		const previous = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Provider, { forkable: true }) },
			{ candidate: candidate(Consumer, { requires: [Provider] }) },
		])
		const next = createPluginCatalogSnapshot(2, [
			{ candidate: candidate(Provider, { forkable: false }) },
			{ candidate: previous.byDefinition.get(pluginDefinitionIndexKey(Consumer))!.candidate },
		])
		const plan = reconcilePluginGraph({
			catalog: next,
			graphPolicy: state({
				autoStart: [consumer],
				forks: [{ definition: Provider, variant: 'fork', forkId: 'cold' }],
				dependencyOverrides: [
					{
						consumer: consumer,
						requirement: Provider,
						provider: fork,
					},
				],
			}),
			policyRevision: 1,
		})

		const kinds = catalogTransitionRejections({ previous, next, plan }).map((issue) => issue.kind)
		expect(kinds).toContain('fork_not_allowed')
		expect(kinds).toContain('explicit_binding_invalid')
	})

	it('validates requirement removal for a non-auto-start override consumer', () => {
		const Provider = definition('Provider')
		const Consumer = definition('Consumer')
		const providerCandidate = candidate(Provider)
		const previous = createPluginCatalogSnapshot(1, [
			{ candidate: providerCandidate },
			{ candidate: candidate(Consumer, { requires: [Provider] }) },
		])
		const next = createPluginCatalogSnapshot(2, [
			{ candidate: providerCandidate },
			{ candidate: candidate(Consumer) },
		])
		const graphPolicy = state({
			autoStart: [node(Provider)],
			dependencyOverrides: [
				{
					consumer: node(Consumer),
					requirement: Provider,
					provider: node(Provider),
				},
			],
		})
		const plan = reconcilePluginGraph({
			catalog: next,
			graphPolicy,
			policyRevision: 1,
		})

		expect(plan.blocked.map((issue) => issue.kind)).toEqual(['requirement_removed'])
		expect(
			catalogTransitionRejections({ previous, next, plan }).map((issue) => issue.kind),
		).toEqual(['requirement_removed'])
	})

	it('blocks a concrete-token provider default without sending it to Core', () => {
		const Provider = definition('ConcreteDefaultProvider')
		const provider = node(Provider)
		const catalog = createPluginCatalogSnapshot(1, [{ candidate: candidate(Provider) }])
		const plan = reconcilePluginGraph({
			catalog,
			graphPolicy: state({
				autoStart: [provider],
				providerDefaults: [{ token: Provider, provider }],
			}),
			policyRevision: 1,
		})

		expect(plan.blocked.map((issue) => issue.kind)).toContain('provider_default_requires_abstract')
		expect(plan.coreOperations.some((operation) => operation.type === 'set-provider-default')).toBe(
			false,
		)
	})

	it('tracks each unavailable explicit provider only when its consumer is needed', () => {
		const root = definition('Root')
		const adapter = definition('Adapter')
		const requirements = [definition('Orders'), definition('Invoices')]
		const overrides = requirements.map((requirement) => ({
			consumer: node(adapter),
			requirement,
			provider: node(definition(requirement.exportName + 'Store')),
		}))
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(root, { requires: [adapter] }) },
			{ candidate: candidate(adapter, { requires: requirements }) },
		])
		const planFor = (autoStart: PluginNodeAddress[]) =>
			reconcilePluginGraph({
				catalog,
				graphPolicy: state({ autoStart, dependencyOverrides: overrides }),
				policyRevision: 1,
			})
		expect(planFor([]).desiredControl.size).toBe(0)
		const plan = planFor([node(root)])
		expect(plan.applied.nodes.size).toBe(0)
		for (const { provider } of overrides) {
			expect(plan.desiredControl.get(pluginNodeIndexKey(provider))?.activationReason).toBe(
				'dependency',
			)
		}
	})

	it('blocks the dependent chain of a missing provider while admitting unrelated nodes', () => {
		const app = definition('App')
		const adapter = definition('Adapter')
		const missing = definition('MissingBackend')
		const independent = definition('Independent')
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(app, { requires: [adapter] }) },
			{ candidate: candidate(adapter, { requires: [missing] }) },
			{ candidate: candidate(independent) },
		])
		const plan = reconcilePluginGraph({
			catalog,
			graphPolicy: state({ autoStart: [node(app), node(independent)] }),
			policyRevision: 1,
		})

		expect(plan.blocked).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ consumer: node(app), requirement: adapter }),
				expect.objectContaining({ consumer: node(adapter), requirement: missing }),
			]),
		)
		expect(plan.coreOperations.filter(({ type }) => type === 'materialize-node')).toEqual([
			expect.objectContaining({ address: node(independent) }),
		])
	})
})

describe('Host Plugin graph publication', () => {
	it('publishes an incomplete cold-boot catalog with an explicit blocked report', async () => {
		const MissingProvider = definition('ColdBootMissingProvider')
		const Consumer = definition('ColdBootBlockedConsumer')
		const consumer = node(Consumer)
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Consumer, { requires: [MissingProvider] }) },
		])
		const coordinator = new PluginHostCoordinator(
			memoryStateStore(state({ autoStart: [consumer] })),
			coreDriver(async () => 'unexpected-core-commit'),
		)

		const report = await coordinator.reconcileStartup(catalog)

		expect(report).toMatchObject({
			catalogRevision: 1,
			core: { status: 'unchanged' },
		})
		expect(report.reconciliation).toEqual([
			expect.objectContaining({
				kind: 'missing_required_provider',
				consumer,
				requirement: MissingProvider,
			}),
		])
		expect(coordinator.catalogSnapshot()).toBe(catalog)
		expect(await coordinator.readCommitted(({ reconciliation }) => reconciliation)).toEqual(
			report.reconciliation,
		)
	})

	it('rejects a live invalid consumer addition without publishing its catalog', async () => {
		const Provider = definition('LiveStableProvider')
		const MissingProvider = definition('LiveMissingProvider')
		const Consumer = definition('LiveInvalidConsumer')
		const provider = node(Provider)
		const consumer = node(Consumer)
		const previous = createPluginCatalogSnapshot(1, [{ candidate: candidate(Provider) }])
		const next = createPluginCatalogSnapshot(2, [
			{ candidate: previous.entries[0]!.candidate },
			{ candidate: candidate(Consumer, { requires: [MissingProvider] }) },
		])
		const store = memoryStateStore(state({ autoStart: [provider] }))
		const coordinator = new PluginHostCoordinator(
			store,
			coreDriver(async ({ onGraphCommitted }) => {
				onGraphCommitted()
				return 'committed'
			}),
		)
		await coordinator.reconcileStartup(previous)
		const activateArtifacts = vi.fn()

		await expect(
			coordinator.update({
				catalog: next,
				onGraphCommitted: activateArtifacts,
				graphPolicyPatch: hostGraphPolicyPatch({
					type: 'set-auto-start',
					node: consumer,
					autoStart: true,
				}),
				lifecycleCommands: [{ address: consumer, desiredState: 'running' }],
				mode: 'live',
			}),
		).rejects.toMatchObject({
			name: 'PluginGraphRejectedError',
			code: 'graph_rejected',
			issues: [
				expect.objectContaining({
					kind: 'missing_required_provider',
					consumer,
					requirement: MissingProvider,
				}),
			],
		})
		expect(activateArtifacts).not.toHaveBeenCalled()
		expect(coordinator.catalogSnapshot()).toBe(previous)
		expect(await coordinator.readCommitted(({ reconciliation }) => reconciliation)).toEqual([])
		expect(store.versionedSnapshot().snapshot.autoStart).toEqual([provider])
	})

	it('publishes the coordinator catalog in the graph-confirmation stack', async () => {
		const Plugin = definition('Published')
		const catalog = createPluginCatalogSnapshot(1, [{ candidate: candidate(Plugin) }])
		const store = memoryStateStore(state({ autoStart: [node(Plugin)] }))
		const events: string[] = []
		let coordinator: PluginHostCoordinator<string>
		const driver = coreDriver(async ({ onGraphCommitted }) => {
			events.push(`before:${coordinator.catalogSnapshot().revision}`)
			onGraphCommitted()
			events.push(`after:${coordinator.catalogSnapshot().revision}`)
			return 'committed'
		})
		coordinator = new PluginHostCoordinator(store, driver)

		await coordinator.update({
			catalog,
			mode: 'cold-boot',
			onGraphCommitted: () => events.push(`artifacts:${coordinator.catalogSnapshot().revision}`),
		})
		expect(events).toEqual(['before:0', 'artifacts:1', 'after:1'])
	})

	it('publishes external policy and accepted document together only after graph confirmation', async () => {
		const Token = definition('PendingToken')
		const Primary = definition('PrimaryProvider')
		const Standby = definition('StandbyProvider')
		const Consumer = definition('PendingConsumer')
		const owner = node(Consumer)
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Primary, { provides: Token }) },
			{ candidate: candidate(Standby, { provides: Token }) },
			{ candidate: candidate(Consumer, { requires: [Token] }) },
		])
		const initial = memoryStateStore(
			state({
				autoStart: [owner],
				providerDefaults: [{ token: Token, provider: node(Primary) }],
			}),
		)
		const defaults = [{ token: Token, provider: node(Standby) }]
		const publishPolicy = vi.fn(() => ({
			revision: 1,
			snapshot: state({ autoStart: [owner], providerDefaults: defaults }),
		}))
		const configConfirmed = vi.fn()
		let fail = false
		const coordinator = new PluginHostCoordinator(
			{ ...initial, stageExternalPolicy: () => publishPolicy },
			coreDriver(async ({ onGraphCommitted }) => {
				if (fail) throw new Error('pre-confirmation graph failure')
				onGraphCommitted()
				return 'committed'
			}),
		)
		await coordinator.reconcileStartup(catalog)
		fail = true
		const apply = () =>
			coordinator.update({
				policyInput: { autoStart: [{ node: owner, autoStart: true }], providerDefaults: defaults },
				assertExternalDocumentCurrent: async () => {},
				onGraphCommitted: configConfirmed,
			})
		await expect(apply()).rejects.toThrow('pre-confirmation graph failure')
		expect(publishPolicy).not.toHaveBeenCalled()
		expect(configConfirmed).not.toHaveBeenCalled()
		fail = false
		await expect(apply()).resolves.toMatchObject({ policyRevision: 1 })
		expect(publishPolicy).toHaveBeenCalledOnce()
		expect(configConfirmed).toHaveBeenCalledOnce()
	})

	it('keeps the coordinator catalog published after a post-PONR Core failure', async () => {
		const Plugin = definition('PointOfNoReturn')
		const firstCatalog = createPluginCatalogSnapshot(1, [{ candidate: candidate(Plugin) }])
		const graphPolicy = state({ autoStart: [node(Plugin)] })
		const afterPonr = new PluginHostCoordinator(
			memoryStateStore(graphPolicy),
			coreDriver(async ({ onGraphCommitted }) => {
				onGraphCommitted()
				throw new Error('post-confirm failure')
			}),
		)
		await expect(
			afterPonr.update({
				catalog: firstCatalog,
				mode: 'cold-boot',
			}),
		).rejects.toThrow('post-confirm failure')
		expect(afterPonr.catalogSnapshot()).toBe(firstCatalog)
	})

	it('rejects definition role changes across an absent intermediate catalog', async () => {
		const Token = definition('StableRoleToken')
		const Provider = definition('StableRoleProvider')

		for (const [first, conflicting] of [
			[
				createPluginCatalogSnapshot(1, [{ candidate: candidate(Provider, { provides: Token }) }]),
				createPluginCatalogSnapshot(3, [{ candidate: candidate(Token) }]),
			],
			[
				createPluginCatalogSnapshot(1, [{ candidate: candidate(Token) }]),
				createPluginCatalogSnapshot(3, [{ candidate: candidate(Provider, { provides: Token }) }]),
			],
		] as const) {
			const coordinator = new PluginHostCoordinator(
				memoryStateStore(state()),
				coreDriver(async () => 'committed'),
			)
			await coordinator.reconcileStartup(first)
			const absent = createPluginCatalogSnapshot(2, [])
			await coordinator.updateCatalog(absent)

			await expect(coordinator.updateCatalog(conflicting)).rejects.toMatchObject({
				name: 'PluginCatalogError',
				code: 'plugin_definition_role_conflict',
			})
			expect(coordinator.catalogSnapshot()).toBe(absent)
		}
	})

	it('rejects restart for an unmaterialized node with a stable typed error', async () => {
		const Plugin = definition('UnavailableRestart')
		const coordinator = new PluginHostCoordinator(
			memoryStateStore(state()),
			coreDriver(async () => 'committed'),
		)
		await coordinator.reconcileStartup(
			createPluginCatalogSnapshot(1, [{ candidate: candidate(Plugin) }]),
		)

		await expect(coordinator.restartNode(node(Plugin))).rejects.toMatchObject({
			name: 'PluginRestartUnavailableError',
			code: 'restart_unavailable',
			state: 'unchanged',
			address: node(Plugin),
		})
	})

	it('does not materialize orphan dependency-only providers of blocked consumers regardless of requires order', () => {
		const depA = definition('OrphanDepA')
		const depB = definition('OrphanDepB')
		const missingC = definition('OrphanMissingC')
		const consumerAB = definition('OrphanConsumerAB')
		const consumerBA = definition('OrphanConsumerBA')

		for (const [consumer, requires] of [
			[consumerAB, [depA, depB]],
			[consumerBA, [depB, depA]],
		] as const) {
			const catalog = createPluginCatalogSnapshot(1, [
				{ candidate: candidate(depA) },
				{ candidate: candidate(depB) },
				{ candidate: candidate(consumer, { requires }) },
			])
			const stopped = reconcilePluginGraph({
				catalog,
				graphPolicy: state({ autoStart: [node(consumer)] }),
				policyRevision: 1,
				sessionIntents: new Map([
					[pluginNodeIndexKey(node(depB)), { address: node(depB), intent: 'stop' as const }],
				]),
			})
			expect(stopped.applied.nodes.size).toBe(0)
			expect(stopped.desiredControl.has(pluginNodeIndexKey(node(depA)))).toBe(false)

			const transitiveCatalog = createPluginCatalogSnapshot(1, [
				{ candidate: candidate(depA) },
				{ candidate: candidate(depB, { requires: [missingC] }) },
				{ candidate: candidate(consumer, { requires }) },
			])
			const transitive = reconcilePluginGraph({
				catalog: transitiveCatalog,
				graphPolicy: state({ autoStart: [node(consumer)] }),
				policyRevision: 1,
			})
			expect(transitive.applied.nodes.size).toBe(0)
			expect(transitive.desiredControl.has(pluginNodeIndexKey(node(depA)))).toBe(false)
		}
	})

	it('rejects a live catalog transition that drops provides from an implicitly selected provider', async () => {
		const AbstractStore = definition('LiveAbstractStore')
		const Impl = definition('LiveImplStore')
		const Consumer = definition('LiveAbstractConsumer')
		const first = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Impl, { provides: AbstractStore }) },
			{ candidate: candidate(Consumer, { requires: [AbstractStore] }) },
		])
		const broken = createPluginCatalogSnapshot(2, [
			{ candidate: candidate(Impl) },
			{ candidate: candidate(Consumer, { requires: [AbstractStore] }) },
		])
		const coordinator = new PluginHostCoordinator(
			memoryStateStore(state({ autoStart: [node(Consumer)] })),
			coreDriver(async ({ onGraphCommitted }) => {
				onGraphCommitted()
				return 'committed'
			}),
		)
		await coordinator.reconcileStartup(first)
		await expect(coordinator.updateCatalog(broken)).rejects.toMatchObject({
			name: 'PluginGraphRejectedError',
			issues: [
				expect.objectContaining({
					kind: 'missing_required_provider',
					consumer: node(Consumer),
					requirement: AbstractStore,
				}),
			],
		})
		expect(coordinator.catalogSnapshot()).toBe(first)
	})

	it('enforces expectedManagedRevision and invokes onGraphCommitted on restart-only updates', async () => {
		const Worker = definition('RestartGuardedWorker')
		const worker = node(Worker)
		let running = true
		const store = memoryStateStore(state({ autoStart: [worker] }))
		store.assertManagedRevision = (expected?: string) => {
			if (expected !== undefined && expected !== 'rev:1') throw new Error('revision mismatch')
		}
		const coordinator = new PluginHostCoordinator(
			store,
			coreDriver(
				async ({ onGraphCommitted }) => {
					onGraphCommitted()
					return 'committed'
				},
				() => running,
			),
		)
		await coordinator.reconcileStartup(
			createPluginCatalogSnapshot(1, [{ candidate: candidate(Worker) }]),
		)
		await expect(
			coordinator.update({
				restartNodes: [worker],
				reason: 'stale-restart',
				expectedManagedRevision: 'rev:stale',
			}),
		).rejects.toThrow('revision mismatch')

		const committed = vi.fn()
		await coordinator.update({
			restartNodes: [worker],
			reason: 'guarded-restart',
			expectedManagedRevision: 'rev:1',
			onGraphCommitted: committed,
		})
		expect(committed).toHaveBeenCalledOnce()
		running = false
	})

	it('canonicalizes multi-command lifecycle updates independently of command order', async () => {
		const Provider = definition('BatchOrderProvider')
		const Consumer = definition('BatchOrderConsumer')
		const catalog = createPluginCatalogSnapshot(1, [
			{ candidate: candidate(Provider) },
			{ candidate: candidate(Consumer, { requires: [Provider] }) },
		])
		for (const commands of [
			[
				{ address: node(Provider), desiredState: 'stopped' as const },
				{ address: node(Consumer), desiredState: 'stopped' as const },
			],
			[
				{ address: node(Consumer), desiredState: 'stopped' as const },
				{ address: node(Provider), desiredState: 'stopped' as const },
			],
		]) {
			const coordinator = new PluginHostCoordinator(
				memoryStateStore(state()),
				coreDriver(async ({ onGraphCommitted }) => {
					onGraphCommitted()
					return 'committed'
				}),
			)
			await coordinator.reconcileStartup(catalog)
			await coordinator.startNode(node(Consumer))
			await coordinator.update({ lifecycleCommands: commands, reason: 'stop-both' })
			const intents = await coordinator.readCommitted(({ sessionIntents }) => sessionIntents.size)
			expect(intents).toBe(0)
		}

		// Explicit multi-start preserves both run intents independently of order so stopping the
		// consumer later keeps the explicitly started provider running.
		for (const commands of [
			[
				{ address: node(Provider), desiredState: 'running' as const },
				{ address: node(Consumer), desiredState: 'running' as const },
			],
			[
				{ address: node(Consumer), desiredState: 'running' as const },
				{ address: node(Provider), desiredState: 'running' as const },
			],
		]) {
			const coordinator = new PluginHostCoordinator(
				memoryStateStore(state()),
				coreDriver(async ({ onGraphCommitted }) => {
					onGraphCommitted()
					return 'committed'
				}),
			)
			await coordinator.reconcileStartup(catalog)
			await coordinator.update({ lifecycleCommands: commands, reason: 'start-both' })
			await coordinator.stopNode(node(Consumer))
			const appliedKeys = await coordinator.readCommitted(({ applied }) => [
				...applied.nodes.keys(),
			])
			expect(appliedKeys).toEqual([pluginNodeIndexKey(node(Provider))])
		}
	})
})

function coreDriver(
	commit: (options: { onGraphCommitted: () => void }) => Promise<string>,
	isRunning: (address: PluginNodeAddress) => boolean = () => false,
): CorePluginGraphDriver<string> {
	return {
		readCommittedDependencyAdjacency: () => ({ nodes: [], required: [], optional: [] }),
		isRunning,
		beginUpdate: () => ({
			materializeNode() {},
			dematerializeNode() {},
			restartNode() {},
			replaceDefinition() {},
			setProviderDefault() {},
			setDependencyOverride() {},
			prepare: () => ({ commit, rollback() {} }),
			rollback() {},
		}),
	}
}
