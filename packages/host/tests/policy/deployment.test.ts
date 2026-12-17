import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { requirePluginService } from '@pluxel/core/internal'
import { expect, it } from 'vitest'
import { plugin, createHost, defineHostService } from '../../src/index'
import { createDocumentStorage } from '../support/document-storage'
import { lowerHostReplacement } from '../support/test-replacement'

let drainArchive: (() => Promise<void>) | undefined

@Plugin()
class Archive extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
	init() {
		return drainArchive
	}

	location(): string {
		const address = this.ctx.pluginInfo.nodeAddress
		return address.variant === 'fork' ? address.forkId : 'default'
	}
}

const destinations: string[] = []

@Plugin()
class Reports extends BasePlugin {
	constructor(private readonly archive: Archive) {
		super()
	}

	init() {
		destinations.push(this.archive.location())
	}
}

it('carries startup choices to the next Host while session Stop stays local', async () => {
	const disk = createDocumentStorage()
	const address = Archive.nodeAddress()
	const options = {
		plugins: [plugin(Archive)],
		document: { storage: () => disk },
		policy: {
			startConcurrency: 1,
			modes: { startConcurrency: 'saved-first' as const },
		},
	}
	await using host = await createHost(options)
	await host.start()
	await host.startNode(address)
	await expect(host.policy.setAutoStart({ node: address, autoStart: true })).resolves.toMatchObject(
		{
			ok: true,
			report: { writtenFields: ['autoStart'] },
		},
	)
	await host.stopNode(address)
	await expect(host.policy.patch({ startConcurrency: 2 })).resolves.toMatchObject({
		ok: true,
		application: 'requires-host-recreation',
		appliedExecution: { startConcurrency: 1 },
	})
	const started: string[] = []
	const Replacement = lowerHostReplacement(
		Archive,
		class extends Archive {
			override init() {
				started.push('new archive')
				return super.init()
			}
		},
		{ forkable: true },
	)
	const selection = [Replacement]
	const refreshing = host.updateCatalog(selection)
	selection.length = 0
	await refreshing
	await expect(host.status()).resolves.toMatchObject({
		statuses: [{ address, autoStart: true, lifecycleState: 'stopped' }],
	})
	expect(started).toEqual([])
	await host.startNode(address)
	expect(started).toEqual(['new archive'])
	await host.stopNode(address)
	await host.close()

	await using next = await createHost(options)
	await next.start()
	await expect(next.policy.get()).resolves.toMatchObject({
		ok: true,
		application: 'applied',
		appliedExecution: { startConcurrency: 2 },
	})
	await expect(next.status()).resolves.toMatchObject({
		statuses: [{ address, autoStart: true, lifecycleState: 'running' }],
	})
})

it('allows saving a shadowed choice but rejects an action that promises to change effective policy', async () => {
	const address = Archive.nodeAddress()
	await using host = await createHost({
		plugins: [plugin(Archive, { autoStart: false, policyMode: 'declared-first' })],
		document: 'session',
	})
	await host.start()
	const choice = { node: address, autoStart: true }
	await expect(host.policy.patch({ autoStart: [choice] })).resolves.toMatchObject({
		ok: true,
		managedInput: { autoStart: [choice] },
		effective: { autoStart: [] },
	})
	await expect(host.policy.setAutoStart({ node: address, autoStart: true })).resolves.toMatchObject(
		{ ok: false, code: 'validation_failed', state: 'unchanged' },
	)
	await expect(
		host.policy.setAutoStart({ node: address, autoStart: false }),
	).resolves.toMatchObject({
		ok: true,
		persistence: { status: 'unchanged' },
	})
	await host.startNode(address)
	await expect(host.status()).resolves.toMatchObject({
		statuses: [{ address, autoStart: false, lifecycleState: 'running' }],
	})
	await expect(host.policy.reset([{ field: 'autoStart', node: address }])).resolves.toMatchObject({
		ok: true,
		managedInput: {},
		effective: { autoStart: [] },
	})
})

@Plugin()
class RegionalReports extends BasePlugin {
	constructor(readonly archive: Archive) {
		super()
	}
}

it('keeps a stored fork selection through removal and reappearance of its provider definition', async () => {
	const consumer = Reports.nodeAddress()
	const provider = Archive.fork('regional').nodeAddress()
	const token = Archive.definitionAddress()
	const disk = createDocumentStorage()
	destinations.length = 0
	await using host = await createHost({
		plugins: [
			plugin(Reports, { autoStart: true }),
			plugin(Archive, { forks: { regional: {} } }),
			plugin(RegionalReports, {
				autoStart: true,
				dependencyOverrides: [{ token, provider }],
			}),
		],
		document: { storage: () => disk },
	})
	await host.start()
	const registry = requirePluginService(host.ctx)
	const pinned = registry.getInstance(RegionalReports)!
	const regional = registry.getInstance(provider)!
	const before = registry.getInstance(Reports)!
	expect(regional).toBeDefined()
	expect(pinned.archive.location()).toBe('regional')
	expect(registry.isRunning(Archive.nodeAddress())).toBe(true)
	expect(await disk.getText('pluxel.yaml')).toBeUndefined()
	await expect(
		host.policy.setDependencyOverride({ consumer, token, provider }),
	).resolves.toMatchObject({
		ok: true,
		report: { writtenFields: ['dependencyOverrides'] },
	})
	const saved = await disk.getText('pluxel.yaml')
	expect(destinations).toEqual(['default', 'regional'])
	expect(registry.isMaterialized(Archive.nodeAddress())).toBe(false)
	expect(registry.getInstance(provider)).toBe(regional)
	expect(registry.getInstance(RegionalReports)).toBe(pinned)
	expect(registry.getInstance(Reports) === before).toBe(false)
	expect(registry.resolvedDependencies(consumer)).toEqual([provider])
	await host.updateCatalog([Reports, RegionalReports])
	await expect(host.status()).resolves.toMatchObject({
		statuses: expect.arrayContaining([
			expect.objectContaining({
				address: consumer,
				desiredState: 'running',
				lifecycleState: 'stopped',
			}),
		]),
	})
	await expect(host.policy.get()).resolves.toMatchObject({
		managedInput: {
			dependencyOverrides: [{ consumer, token, provider }],
		},
	})
	await host.updateCatalog([Reports, RegionalReports, Archive])
	expect(destinations).toEqual(['default', 'regional', 'regional'])
	expect(await disk.getText('pluxel.yaml')).toBe(saved)
})

export abstract class Mailbox extends BasePlugin {
	abstract addressLabel(): string
}

@Plugin({ provides: Mailbox })
class EastMailbox extends Mailbox {
	addressLabel() {
		return 'east'
	}
}

@Plugin({ provides: Mailbox })
class WestMailbox extends Mailbox {
	addressLabel() {
		return 'west'
	}
}

const mailboxUsed: string[] = []

@Plugin()
class Digest extends BasePlugin {
	constructor(private readonly mailbox: Mailbox) {
		super()
	}
	init() {
		mailboxUsed.push(this.mailbox.addressLabel())
	}
}

@Plugin()
class DigestSchedule extends BasePlugin {
	constructor(readonly digest: Digest) {
		super()
	}
}

it('keeps a transitive explicit selection blocked until its provider returns', async () => {
	const consumer = Digest.nodeAddress()
	const provider = EastMailbox.nodeAddress()
	const token = Mailbox.definitionAddress()
	mailboxUsed.length = 0
	await using host = await createHost({
		plugins: [
			plugin(DigestSchedule, { autoStart: true }),
			plugin(Digest, { dependencyOverrides: [{ token, provider }] }),
			plugin(EastMailbox),
			plugin(WestMailbox, { autoStart: true }),
		],
		document: 'session',
	})
	await host.start()
	const registry = requirePluginService(host.ctx)
	const alternate = registry.getInstance(WestMailbox)
	expect(alternate).toBeDefined()
	expect(mailboxUsed).toEqual(['east'])

	const report = await host.updateCatalog([DigestSchedule, Digest, WestMailbox])
	expect(mailboxUsed).toEqual(['east'])
	expect(report.reconciliation).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ kind: 'provider_unavailable', consumer, provider }),
			expect.objectContaining({
				kind: 'missing_required_provider',
				consumer: DigestSchedule.nodeAddress(),
			}),
		]),
	)
	expect(registry.isMaterialized(consumer)).toBe(false)
	expect(registry.isMaterialized(DigestSchedule.nodeAddress())).toBe(false)
	expect(registry.getInstance(WestMailbox)).toBe(alternate)

	await host.updateCatalog([DigestSchedule, Digest, EastMailbox, WestMailbox])
	expect(mailboxUsed).toEqual(['east', 'east'])
	expect(registry.isRunning(DigestSchedule)).toBe(true)
	expect(registry.getInstance(WestMailbox)).toBe(alternate)
})

it.each([false, true])(
	'infers a provider and uses the remaining implementation without saving a selection (readOnly=%s)',
	async (readOnly) => {
		const disk = createDocumentStorage()
		mailboxUsed.length = 0
		await using host = await createHost({
			plugins: [plugin(WestMailbox), plugin(Digest, { autoStart: true }), plugin(EastMailbox)],
			document: { storage: () => disk, readOnly },
		})
		await host.start()
		expect(mailboxUsed).toEqual(['east'])
		await host.updateCatalog([Digest, WestMailbox])
		expect(mailboxUsed).toEqual(['east', 'west'])
		expect(await disk.getText('pluxel.yaml')).toBeUndefined()
	},
)

it('rechecks a queued startup choice and fork request after their catalog entry is removed', async () => {
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	await using host = await createHost({
		plugins: [plugin(Archive)],
		document: 'session',
	})
	await host.start()
	const address = Archive.nodeAddress()
	drainArchive = async () => {
		entered.resolve()
		await release.promise
	}
	try {
		await host.startNode(address)
		const removing = host.updateCatalog([])
		await entered.promise
		const choosing = host.policy.setAutoStart({ node: address, autoStart: true })
		const creating = host.forks.ensure(Archive.fork('late'))
		release.resolve()
		await removing
		await expect(choosing).resolves.toMatchObject({
			ok: false,
			code: 'validation_failed',
			state: 'unchanged',
		})
		await expect(creating).resolves.toMatchObject({ ok: false, code: 'definition_unavailable' })
		await expect(host.policy.get()).resolves.toMatchObject({ managedInput: {} })
	} finally {
		drainArchive = undefined
		release.resolve()
	}
})

it('protects referenced fork metadata and serializes later overrides behind its removal', async () => {
	const fork = Archive.fork('retired')
	const consumer = Reports.nodeAddress()
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	let cleanups = 0
	await using host = await createHost({
		plugins: [plugin(Archive), plugin(Reports)],
		document: 'session',
		services: [
			defineHostService({
				name: 'fork-metadata',
				provides: [],
				async removeNodeMetadata() {
					cleanups++
					entered.resolve()
					await release.promise
				},
			}),
		],
	})
	await host.start()
	await expect(host.forks.ensure(fork)).resolves.toMatchObject({ ok: true })
	const bind = () => host.policy.setDependencyOverride({ consumer, token: Archive, provider: fork })
	try {
		const initial = bind()
		const refused = host.forks.remove(fork)
		await expect(initial).resolves.toMatchObject({ ok: true })
		await expect(refused).resolves.toMatchObject({
			ok: false,
			code: 'fork_referenced',
			state: 'unchanged',
			references: [{ consumer, token: Archive.definitionAddress() }],
		})
		expect(cleanups).toBe(0)
		await expect(
			host.policy.setDependencyOverride({ consumer, token: Archive, provider: null }),
		).resolves.toMatchObject({ ok: true })
		const removing = host.forks.remove(fork)
		await entered.promise
		const stale = bind()
		release.resolve()
		await expect(removing).resolves.toMatchObject({ ok: true, status: 'removed' })
		await expect(stale).resolves.toMatchObject({
			ok: false,
			code: 'validation_failed',
			state: 'unchanged',
		})
		expect(cleanups).toBe(1)
	} finally {
		release.resolve()
	}
})

it('rejects a replacement that would invalidate a saved fork and leaves it startable', async () => {
	const fork = Archive.fork('existing')
	const Next = lowerHostReplacement(Archive, class extends Archive {})
	await using host = await createHost({
		plugins: [plugin(Archive)],
		document: 'session',
	})
	await host.start()
	await expect(host.forks.ensure(fork)).resolves.toMatchObject({ ok: true })
	await expect(host.updateCatalog([Next])).rejects.toMatchObject({ code: 'graph_rejected' })
	await host.startNode(fork)
	const status = await host.status()
	expect(status.statuses).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ address: fork.nodeAddress(), lifecycleState: 'running' }),
		]),
	)
	await expect(host.forks.remove(fork)).resolves.toMatchObject({ ok: true, status: 'removed' })
	await host.updateCatalog([Next])
	await expect(host.forks.ensure(Archive.fork('late'))).resolves.toMatchObject({
		ok: false,
		code: 'not_forkable',
	})
})
