import {
	BasePlugin,
	parsePluginNodeAddress,
	Plugin,
	PLUXEL_SPEC,
	type PluginInit,
} from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { plugin, createHost } from '@pluxel/host'
import { requirePluginHostCoordinator } from '@pluxel/host/internal'
import { RpcStub } from 'capnweb'
import * as v from 'valibot'
import { expect, it, vi } from 'vitest'
import { managementAccess } from '../../src/management/access'
import { createRuntimeManagementClient } from '../../src/management/client'
import { management } from '@pluxel/services/management'
import { createHostManagementTarget } from '@pluxel/services/management/endpoint'

abstract class Queue extends BasePlugin {}

@Plugin({ provides: Queue })
class LocalQueue extends Queue {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
}

@Plugin({ provides: Queue })
class BackupQueue extends Queue {}

@Plugin()
class Reporter extends BasePlugin {}

const config = v.object({ endpoint: v.optional(v.pipe(v.string(), v.trim()), 'default') })

@Plugin()
class Dispatcher extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true, config } as const
	readonly config = this.$use.config(config)

	constructor(readonly queue: Queue) {
		super()
	}

	override init(init: PluginInit) {
		if (this.config.endpoint === 'offline') throw new Error('queue connection failed')
		init.onConfigUpdate(this.config, ({ desired }) => {
			if (desired.endpoint === 'offline') throw new Error('queue connection failed')
		})
	}
}

const primary = parsePluginNodeAddress(LocalQueue.nodeAddress())
const canary = LocalQueue.fork('canary').nodeAddress()
const dispatcher = parsePluginNodeAddress(Dispatcher.nodeAddress())
const startDispatcher = { address: dispatcher, command: 'start' } as const
const conflict = { ok: false, code: 'revision_conflict', state: 'unchanged' }

function application() {
	return createHost({
		plugins: [
			plugin(LocalQueue),
			plugin(BackupQueue),
			plugin(Reporter),
			plugin(Dispatcher, {
				forks: { canary: { configMode: 'saved-first', config: { endpoint: 'offline' } } },
			}),
		],
		services: [managementAccess(), management()],
		policy: {
			modes: { providerDefaults: 'saved-first' },
			providerDefaults: [{ token: Queue.definitionAddress(), provider: LocalQueue }],
		},
		document: 'session',
	})
}

it('reports a failed fork start, keeps its diagnostic across unrelated work, and clears it on recovery', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	const fork = Dispatcher.fork('canary').nodeAddress()
	const command = { address: fork, command: 'start' } as const
	const failed = await client.plugins.applyLifecycleCommands([command])
	expect(failed).toMatchObject({
		ok: false,
		status: 'applied-with-issues',
		results: [
			{
				address: fork,
				code: 'lifecycle_failed',
				control: { desiredState: 'running', lifecycleState: 'stopped' },
				report: {
					core: {
						summary: { lifecycleReport: { issues: [{ plugin: fork, kind: 'start_failed' }] } },
					},
				},
			},
		],
	})
	const graph = await client.dependencies.graph()
	expect(graph.nodes).toContainEqual(
		expect.objectContaining({
			effective: true,
			status: expect.objectContaining({
				address: parsePluginNodeAddress(fork),
				lifecycleState: 'stopped',
				issues: [
					expect.objectContaining({ code: 'start_failed', message: 'queue connection failed' }),
				],
			}),
		}),
	)
	await client.plugins.applyLifecycleCommands([
		{ address: Reporter.nodeAddress(), command: 'start' },
	])
	expect(await client.plugins.status(Reporter.nodeAddress())).toMatchObject({
		value: { lifecycleState: 'running' },
	})
	expect(await client.plugins.status(fork)).toMatchObject({
		value: { issues: [{ message: 'queue connection failed' }] },
	})
	expect(await client.config.patch(fork, { set: { endpoint: 'ready' } })).toMatchObject({
		ok: true,
		application: 'deferred',
	})
	expect(await client.plugins.applyLifecycleCommands([command])).toMatchObject({ ok: true })
	expect(await client.plugins.status(fork)).toMatchObject({
		value: { lifecycleState: 'running', issues: [] },
	})
	const recovered = await client.dependencies.graph()
	expect(recovered.nodes).toContainEqual(
		expect.objectContaining({
			status: expect.objectContaining({
				address: parsePluginNodeAddress(fork),
				lifecycleState: 'running',
				issues: [],
			}),
		}),
	)
})

it('previews and saves input through Management, while an older editor keeps its stale revision', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	await client.plugins.applyLifecycleCommands([startDispatcher])
	const before = await client.config.get(dispatcher)
	if (before.ok === false) throw new Error(before.message)
	const patch = { set: { endpoint: '   offline   ' } }
	const revision = { expectedManagedRevision: before.managedRevision }
	expect(
		await client.config.patch(dispatcher, { remove: [['__proto__', 'endpoint']] }),
	).toMatchObject({ ok: false, code: 'invalid_input', state: 'unchanged' })
	expect(await client.config.validate(dispatcher, patch, revision)).toMatchObject({
		ok: true,
		config: { endpoint: 'offline' },
		persistence: { status: 'unchanged' },
	})
	expect(await client.config.get(dispatcher)).toMatchObject({
		managedRevision: before.managedRevision,
		managedInput: null,
	})
	const saved = await client.config.patch(dispatcher, patch, revision)
	expect(saved).toMatchObject({
		ok: true,
		managedInput: patch.set,
		config: { endpoint: 'offline' },
		application: 'saved-not-applied',
		applyFailure: { code: 'listener_failed' },
		persistence: { status: 'confirmed' },
		appliedRevision: before.appliedRevision,
	})
	if (saved.ok === false) throw new Error(saved.message)
	expect(await client.config.validate(dispatcher, { set: { endpoint: 99 } }, revision)).toEqual({
		...conflict,
		message: 'Managed config changed; refresh before editing.',
		managedRevision: saved.managedRevision,
	})
	expect(await client.config.validate(dispatcher, { set: { endpoint: 99 } })).toMatchObject({
		ok: false,
		code: 'validation_failed',
		managedRevision: saved.managedRevision,
	})
	expect(await client.config.reset(dispatcher, undefined, revision)).toMatchObject(conflict)
	expect(await client.config.get(dispatcher)).toMatchObject({ managedInput: patch.set })
	expect(
		await client.config.reset(dispatcher, undefined, {
			expectedManagedRevision: saved.managedRevision,
		}),
	).toMatchObject({
		ok: true,
		managedInput: null,
		config: { endpoint: 'default' },
	})
})

it('uses a batch receipt to undo saved auto-start choices and detects another operator’s edit', async () => {
	await using host = await application()
	await host.start()
	using first = new RpcStub(createHostManagementTarget(host.ctx))
	using second = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(first)
	const other = createRuntimeManagementClient(second)
	const priorPolicy = await client.policy.patch({
		autoStart: [{ node: primary, autoStart: false }],
	})
	if (priorPolicy.ok === false) throw new Error(priorPolicy.message)
	const changed = await client.plugins.setAutoStart(
		[primary, dispatcher].map((address) => ({ address, autoStart: true })),
		{ expectedManagedRevision: priorPolicy.managedRevision },
	)
	expect(changed).toMatchObject({
		ok: true,
		results: [primary, dispatcher].map((address) => ({
			address,
			control: { autoStart: true, lifecycleState: 'stopped' },
		})),
	})
	if (!changed.managedRevision) throw new Error('Expected a batch revision')
	const undo = {
		autoStart: [{ node: primary, autoStart: false }],
		reset: [{ field: 'autoStart', node: dispatcher }],
	} as const
	const afterEdit = await other.policy.patch({
		autoStart: [{ node: dispatcher, autoStart: false }],
	})
	if (afterEdit.ok === false) throw new Error(afterEdit.message)
	expect(
		await client.policy.patch(undo, { expectedManagedRevision: changed.managedRevision }),
	).toMatchObject(conflict)
	expect(await client.policy.get()).toMatchObject({ managedRevision: afterEdit.managedRevision })
	expect(
		await client.policy.patch(undo, { expectedManagedRevision: afterEdit.managedRevision }),
	).toMatchObject({
		ok: true,
		managedInput: { autoStart: [{ node: primary, autoStart: false }] },
	})
})

it('selects the provider and persists its default before the next queued read', async () => {
	await using host = await application()
	await host.start()
	using target = createHostManagementTarget(host.ctx)
	const coordinator = requirePluginHostCoordinator(host.ctx)
	const backup = parsePluginNodeAddress(BackupQueue.nodeAddress())
	const before = await host.policy.get()
	if (before.ok === false) throw new Error(before.message)
	using adjacency = vi.spyOn(requirePluginService(host.ctx), 'readCommittedDependencyAdjacency')
	const change = target.setPluginProviderPolicyDefaultDto(
		{ policyOwner: primary, provider: backup },
		{ expectedManagedRevision: before.managedRevision },
	)
	const nextRead = coordinator.readCommitted(
		({ graphPolicy }) => graphPolicy.snapshot.providerDefaults,
	)
	expect(await change).toMatchObject({ ok: true })
	expect(await nextRead).toContainEqual({ token: Queue.definitionAddress(), provider: backup })
	expect(
		await target.setPluginProviderPolicyDefaultDto(
			{ policyOwner: primary, provider: null },
			{ expectedManagedRevision: before.managedRevision },
		),
	).toMatchObject(conflict)
	expect(adjacency).not.toHaveBeenCalled()
})

it('reads command receipts and exact plugin status without enumerating the runtime graph', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	using adjacency = vi.spyOn(requirePluginService(host.ctx), 'readCommittedDependencyAdjacency')
	expect(await client.plugins.applyLifecycleCommands([startDispatcher])).toMatchObject({
		ok: true,
		results: [{ control: { lifecycleState: 'running', sessionIntent: 'run' } }],
	})
	expect(
		await client.plugins.setAutoStart([{ address: dispatcher, autoStart: true }]),
	).toMatchObject({
		ok: true,
		results: [{ control: { lifecycleState: 'running', autoStart: true } }],
	})
	using running = vi.spyOn(requirePluginService(host.ctx), 'isRunning')
	expect(await client.plugins.status(dispatcher)).toMatchObject({
		ok: true,
		value: { address: dispatcher, lifecycleState: 'running' },
	})
	expect(running).toHaveBeenCalledOnce()
	expect(adjacency).not.toHaveBeenCalled()
})

it('switches a running consumer to one named fork and requires clearing its reference before removal', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	await client.plugins.applyLifecycleCommands([startDispatcher])
	const requirement = Queue.definitionAddress()
	const selectFor = { consumer: dispatcher, token: requirement }
	const backup = parsePluginNodeAddress(BackupQueue.nodeAddress())
	expect(await client.dependencies.inspectConsumerRequirements(dispatcher)).toMatchObject({
		ok: true,
		items: [{ requirement, consumerOverride: null, inheritedProvider: primary }],
	})
	expect(
		await client.forks.ensure({
			fork: canary,
			autoStart: true,
			selectFor: { consumer: dispatcher, token: BackupQueue.definitionAddress() },
		}),
	).toMatchObject({ ok: false, code: 'requirement_not_found', state: 'unchanged' })
	expect(await client.plugins.status(canary)).toEqual({ ok: true, value: null })
	const ensured = await client.forks.ensure({ fork: canary, selectFor })
	expect(ensured).toMatchObject({ ok: true, fork: canary, status: 'applied' })
	using projectGraph = vi.spyOn(requirePluginService(host.ctx), 'readCommittedDependencyAdjacency')
	expect(await client.dependencies.inspectProviderPolicy(canary)).toEqual({ ok: true, value: null })
	const defaults = await client.dependencies.inspectProviderPolicy(primary)
	if (defaults.ok === false) throw new Error(defaults.error)
	expect(defaults.value?.token).toEqual(requirement)
	expect(defaults.value?.options).toHaveLength(2)
	expect(defaults.value?.options).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ address: backup }),
			expect.objectContaining({ address: primary }),
		]),
	)
	expect(projectGraph).not.toHaveBeenCalled()
	expect(
		await client.dependencies.setProviderPolicyDefault({ policyOwner: primary, provider: backup }),
	).toMatchObject({ ok: true })
	expect(await client.dependencies.inspectConsumerRequirements(dispatcher)).toMatchObject({
		ok: true,
		items: [
			{
				requirement,
				consumerOverride: canary,
				inheritedProvider: backup,
				options: expect.arrayContaining([
					expect.objectContaining({ address: parsePluginNodeAddress(canary) }),
				]),
			},
		],
	})
	const graph = await client.dependencies.graph()
	expect(graph.edges).toContainEqual(
		expect.objectContaining({
			consumer: dispatcher,
			requirement,
			resolution: {
				provider: parsePluginNodeAddress(canary),
				state: 'resolved',
				via: 'dependency-override',
			},
			effective: true,
		}),
	)
	expect(await client.forks.remove(canary)).toMatchObject({
		ok: false,
		code: 'fork_referenced',
		state: 'unchanged',
		references: [selectFor],
	})
	expect(
		await client.dependencies.setConsumerOverride({
			consumer: dispatcher,
			requirement,
			provider: null,
		}),
	).toMatchObject({ ok: true })
	expect(await client.forks.remove(canary)).toMatchObject({
		ok: true,
		status: 'removed',
		fork: canary,
	})
	expect(await client.plugins.status(canary)).toEqual({ ok: true, value: null })
	expect(await client.forks.remove(canary)).toMatchObject({ ok: true, status: 'already-absent' })
})

it('follows confirmed application revisions across start, stop and retry over the management session', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	const initial = await client.config.get(dispatcher)
	if (initial.ok === false) throw new Error(initial.message)
	const notices: Array<{ appliedRevision: number | null; desiredRevision: number }> = []
	using _subscription = await client.config.follow(dispatcher, (notice) => {
		notices.push(notice)
	})
	await expect.poll(() => notices.at(-1)?.appliedRevision).toBe(null)
	await client.plugins.applyLifecycleCommands([startDispatcher])
	await expect.poll(() => notices.at(-1)?.appliedRevision).toBe(initial.desiredRevision)
	const saved = await client.config.patch(
		dispatcher,
		{ set: { endpoint: 'offline' } },
		{ expectedManagedRevision: initial.managedRevision },
	)
	if (saved.ok === false) throw new Error(saved.message)
	expect(saved).toMatchObject({
		adoptionSource: 'management',
		application: 'saved-not-applied',
		applyFailure: { path: [] },
	})
	await expect.poll(() => notices.at(-1)?.desiredRevision).toBe(saved.desiredRevision)
	const beforeRetry = notices.length
	expect(await client.config.apply(dispatcher, saved.desiredRevision)).toMatchObject({
		adoptionSource: 'retry',
		desiredRevision: saved.desiredRevision,
		persistence: { status: 'unchanged' },
	})
	await expect.poll(() => notices.length).toBeGreaterThan(beforeRetry)
	await client.plugins.applyLifecycleCommands([{ address: dispatcher, command: 'stop' }])
	await expect.poll(() => notices.at(-1)?.appliedRevision).toBe(null)
	expect(await client.config.get(dispatcher)).toMatchObject({
		application: 'deferred',
		managedRevision: saved.managedRevision,
	})
})

it('checks both the policy and configuration baselines before creating or stopping a configured fork', async () => {
	await using host = await application()
	await host.start()
	using remote = new RpcStub(createHostManagementTarget(host.ctx))
	const client = createRuntimeManagementClient(remote)
	const policy = await client.policy.get()
	if (policy.ok === false) throw new Error(policy.message)
	const fork = Dispatcher.fork('night').nodeAddress()
	expect(await client.plugins.status(fork)).toEqual({ ok: true, value: null })
	const configBefore = await client.deployment.status(fork)
	await expect(
		client.config.patch(dispatcher, { set: { endpoint: 'changed elsewhere' } }),
	).resolves.toMatchObject({ ok: true })
	const input = { fork, autoStart: true, config: { endpoint: 'online' } }
	const options = {
		expectedManagedRevision: policy.managedRevision,
		expectedConfigManagedRevision: configBefore.managedRevision,
	}
	expect(
		await client.forks.ensure(input, { ...options, expectedManagedRevision: 'stale' }),
	).toMatchObject({
		ok: false,
		code: 'policy_revision_conflict',
		state: 'unchanged',
		managedRevision: policy.managedRevision,
	})
	expect(
		await client.forks.ensure(input, { ...options, expectedConfigManagedRevision: 'stale' }),
	).toMatchObject({
		ok: false,
		code: 'config_revision_conflict',
		state: 'unchanged',
		managedRevision: configBefore.managedRevision,
	})
	const afterConflicts = await client.deployment.status(fork)
	expect(afterConflicts.managedRevision).toBe(configBefore.managedRevision)
	expect(await client.forks.ensure(input, options)).toMatchObject({ ok: true, status: 'deferred' })
	const latestConfig = await client.deployment.status(fork)
	expect(latestConfig.managedRevision).not.toBe(configBefore.managedRevision)
	expect(
		await client.plugins.applyLifecycleCommands([{ address: fork, command: 'start' }]),
	).toMatchObject({ ok: true })
	expect(await client.config.get(fork)).toMatchObject({
		ok: true,
		config: input.config,
		managedRevision: latestConfig.managedRevision,
	})
	const latestPolicy = await client.policy.get()
	if (latestPolicy.ok === false) throw new Error(latestPolicy.message)
	expect(
		await client.forks.remove(fork, {
			...options,
			expectedManagedRevision: latestPolicy.managedRevision,
		}),
	).toMatchObject({
		ok: false,
		code: 'config_revision_conflict',
		state: 'unchanged',
		managedRevision: latestConfig.managedRevision,
	})
	expect(await client.config.get(fork)).toMatchObject({
		application: 'applied',
		managedInput: input.config,
	})
})
