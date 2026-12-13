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
	catalogTransitionRejections,
	createPluginCatalogSnapshot,
	reconcilePluginGraph,
	PluginHostCoordinator,
	hostGraphPolicyPatch,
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
		expect(coordinator.reconciliationIssues()).toEqual(report.reconciliation)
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
		expect(coordinator.reconciliationIssues()).toEqual([])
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
