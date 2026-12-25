import {
	BasePlugin,
	DetachedPluginTargetError,
	Plugin,
	definePluginRef,
	formatPluginNodeReference,
	type PluginInit,
	type PluginNodeAddress,
} from '@pluxel/core'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { defineApplication as definePortableApplication } from '../../src/application'
import { createWorkerHost } from '../../src/cloudflare'
import { createHost, defineHostApplication, plugin, startHost } from '../../src/index'
import { createScriptScope } from '../../src/agent-runtime'
import { snapshotHostDeclarations } from '../../src/node-declarations'
import { HostPolicyInputError, snapshotHostPolicy } from '../../src/policy-input'
import { createDocumentStorage } from '../support/document-storage'

const NodeSchema = v.object({
	label: v.optional(v.string(), 'schema-default'),
})

@Plugin()
class ForkableNode extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof NodeSchema
	readonly config = this.$use.config(NodeSchema)
	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, () => {})
	}
}

@Plugin()
class PlainNode extends BasePlugin {}

@Plugin({ category: 'Declared' })
class DeclaredCategoryNode extends BasePlugin {
	static readonly forkable = true
}

@Plugin()
class ExternalNode extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof NodeSchema
	readonly config = this.$use.config(NodeSchema)
}

const ExternalNodeRef = definePluginRef<ExternalNode>()

describe('flat plugin declarations, policy.defaultAutoStart, and simplified Host contracts', () => {
	it('accepts bare classes, bare forks, and flat plugin() declarations in any order while preserving catalog order', () => {
		const { options } = snapshotHostDeclarations({
			plugins: [
				plugin(ForkableNode.fork('east'), { config: { label: 'east' } }),
				PlainNode,
				ForkableNode,
				ForkableNode.fork('west'),
			],
		})

		expect(options.plugins).toEqual([PlainNode, ForkableNode])
		expect(options.declaredNodes).toEqual([
			ForkableNode.fork('east').nodeAddress(),
			PlainNode.nodeAddress(),
			ForkableNode.nodeAddress(),
			ForkableNode.fork('west').nodeAddress(),
		])
		expect(options.policy.declared.forks).toEqual([
			{ node: ForkableNode.fork('east').nodeAddress(), deploy: true },
			{ node: ForkableNode.fork('west').nodeAddress(), deploy: true },
		])
	})

	it('rejects forks without a registered default node, plain objects, detached forks, and duplicate nodes', () => {
		expect(() =>
			snapshotHostDeclarations({
				plugins: [ForkableNode.fork('orphan')],
			}),
		).toThrow(/requires default node/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [{ plugin: PlainNode } as never],
			}),
		).toThrow(/Plugin constructor, Plugin\.fork\(id\), or plugin\(\) declaration/)

		const detachedFork = { ...ForkableNode.fork('east') }
		expect(() => plugin(detachedFork as never)).toThrow(DetachedPluginTargetError)
		expect(() =>
			snapshotHostDeclarations({
				plugins: [ForkableNode, detachedFork as never],
			}),
		).toThrow(DetachedPluginTargetError)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [PlainNode, plugin(PlainNode, { autoStart: true })],
			}),
		).toThrow(/plugins\[1\] duplicates plugins\[0\]/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [
					ForkableNode,
					ForkableNode.fork('east'),
					plugin(ForkableNode.fork('east'), { autoStart: true }),
				],
			}),
		).toThrow(/plugins\[2\] duplicates plugins\[1\]/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [PlainNode],
				externalPlugins: [{ target: PlainNode.nodeAddress() }],
			}),
		).toThrow(/externalPlugins\[0\] duplicates plugins\[0\]/)
	})

	it('enforces deploy: false semantics on forks and rejects deploy on default targets or bare PluginRef', () => {
		expect(() => plugin(ForkableNode, { deploy: false } as never)).toThrow(/unsupported "deploy"/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [
					ForkableNode,
					plugin(ForkableNode.fork('staged'), { deploy: false, autoStart: true } as never),
				],
			}),
		).toThrow(/with deploy: false cannot enable autoStart or declare dependencyOverrides/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [
					ForkableNode,
					plugin(ForkableNode.fork('staged'), {
						deploy: false,
						dependencyOverrides: [],
					} as never),
				],
			}),
		).toThrow(/with deploy: false cannot enable autoStart or declare dependencyOverrides/)

		expect(() =>
			snapshotHostDeclarations({
				externalPlugins: [{ target: ExternalNodeRef as never }],
			}),
		).toThrow(/externalPlugins\[0\]\.target must be a Plugin node target/)

		expect(() =>
			snapshotHostDeclarations({
				externalPlugins: [{ target: ExternalNodeRef.nodeAddress(), deploy: false } as never],
			}),
		).toThrow(/externalPlugins\[0\]\.deploy is only supported on fork targets/)

		// externalPlugins allows fork-only declarations without declaring a default node
		const { options } = snapshotHostDeclarations({
			externalPlugins: [
				{ target: ExternalNodeRef.nodeAddress('live'), config: { label: 'live' } },
				{
					target: ExternalNodeRef.nodeAddress('predeclared'),
					deploy: false,
					config: { label: 'staged' },
				},
			],
		})
		expect(options.policy.declared.forks).toEqual([
			{ node: ExternalNodeRef.nodeAddress('live'), deploy: true },
		])
		expect(options.declaredNodes).toEqual([
			ExternalNodeRef.nodeAddress('live'),
			ExternalNodeRef.nodeAddress('predeclared'),
		])
	})

	it('expands policy.defaultAutoStart to plugins only, skips explicit autoStart: false and deploy: false, and never persists it', async () => {
		expect(() => snapshotHostPolicy({ defaultAutoStart: 'yes' as never })).toThrow(
			HostPolicyInputError,
		)
		expect(snapshotHostPolicy({ defaultAutoStart: true }).declared).toEqual({})

		expect(() =>
			snapshotHostDeclarations({
				policy: { defaultAutoStart: 1 as never },
				plugins: [PlainNode],
			}),
		).toThrow(/policy\.defaultAutoStart must be a boolean/)

		const disk = createDocumentStorage()
		await using host = await createHost({
			document: { storage: () => disk },
			policy: { defaultAutoStart: true },
			plugins: [
				PlainNode,
				plugin(ForkableNode, { autoStart: false, config: { label: 'stopped-default' } }),
				ForkableNode.fork('east'),
				plugin(ForkableNode.fork('staged'), {
					deploy: false,
					config: { label: 'predeclared' },
				}),
			],
			externalPlugins: [
				{ target: ExternalNodeRef.nodeAddress() },
				{ target: ExternalNodeRef.nodeAddress('ext'), config: { label: 'ext' } },
			],
		})
		await host.start()

		const overview = await host.status()
		const findStatus = (node: PluginNodeAddress) =>
			overview.statuses.find(
				(s) => formatPluginNodeReference(s.address) === formatPluginNodeReference(node),
			)
		expect(findStatus(PlainNode.nodeAddress())?.lifecycleState).toBe('running')
		expect(findStatus(ForkableNode.nodeAddress())?.lifecycleState).toBe('stopped')
		expect(findStatus(ForkableNode.fork('east').nodeAddress())?.lifecycleState).toBe('running')
		expect(findStatus(ForkableNode.fork('staged').nodeAddress())).toMatchObject({
			availability: 'unavailable',
			autoStart: false,
			desiredState: 'stopped',
			lifecycleState: 'stopped',
		})

		const policy = await host.policy.get()
		if (policy.ok === false) throw new Error(policy.message)
		expect(policy.effective.autoStart).toEqual([
			PlainNode.nodeAddress(),
			ForkableNode.fork('east').nodeAddress(),
		])
		expect(policy.managedInput).toEqual({})
		expect('defaultAutoStart' in policy.effective).toBe(false)

		// Strongly typed config read/patch and forks.ensure + deployment.previewPending
		const cfg = await host.config.get(ForkableNode)
		expect(cfg).toMatchObject({ ok: true, config: { label: 'stopped-default' } })
		const patched = await host.config.patch(ForkableNode.fork('east'), {
			set: { label: 'updated-east' },
		})
		expect(patched).toMatchObject({ ok: true, config: { label: 'updated-east' } })
		const ensured = await host.forks.ensure(ForkableNode.fork('created'), {
			config: { label: 'created-label' },
			autoStart: true,
		})
		expect(ensured).toMatchObject({ ok: true, status: 'deferred' })
		await host.startNode(ForkableNode.fork('created'))
		expect(await host.config.get(ForkableNode.fork('created'))).toMatchObject({
			ok: true,
			config: { label: 'created-label' },
		})

		expect(await host.deployment.previewPending()).toBeNull()
		await using scope = createScriptScope({ ctx: host.ctx })
		expect(await scope.sdk.deployment.previewPending()).toBeNull()
	})

	it('accepts PortableApplicationFactory directly in startHost and supports defineHostApplication & createWorkerHost', async () => {
		const portable = definePortableApplication(({ env }) => ({
			document: 'session',
			policy: { defaultAutoStart: true },
			plugins: [
				plugin(ForkableNode, { config: { label: `portable:${env.TAG ?? ''}` } }),
				PlainNode,
			],
		}))
		await using portableHost = await startHost(portable, { env: { TAG: 'ok' } })
		expect(await portableHost.config.get(ForkableNode)).toMatchObject({
			ok: true,
			config: { label: 'portable:ok' },
		})
		const portableStatus = await portableHost.status()
		expect(portableStatus.summary.running).toBe(2)

		const nodeApp = defineHostApplication<{ tag: string }>(({ bindings }) => ({
			document: 'session',
			plugins: [plugin(ForkableNode, { autoStart: true, config: { label: bindings.tag } })],
		}))
		await using nodeHost = await startHost(nodeApp, { bindings: { tag: 'node-app' } })
		expect(await nodeHost.config.get(ForkableNode)).toMatchObject({
			ok: true,
			config: { label: 'node-app' },
		})

		await using worker = createWorkerHost(portable)
		const reply = await worker.run(
			{ env: { TAG: 'worker' }, ctx: { waitUntil() {} } },
			async (sdk) => {
				const snap = await sdk.plugin(ForkableNode).config.get()
				const pending = await sdk.deployment.previewPending()
				return { label: snap.config.label, pending }
			},
		)
		expect(reply).toEqual({ label: 'portable:worker', pending: null })
	})

	it('validates and propagates Host plugin({ category }) overrides across default and fork nodes', async () => {
		expect(() =>
			snapshotHostDeclarations({
				plugins: [plugin(PlainNode, { category: '  bad  ' })],
			}),
		).toThrow(/category must be a non-empty string of at most 64 characters/)

		expect(() =>
			snapshotHostDeclarations({
				plugins: [
					plugin(DeclaredCategoryNode, { category: 'Alpha' }),
					plugin(DeclaredCategoryNode.fork('east'), { category: 'Beta' }),
				],
			}),
		).toThrow(/conflicts with an earlier category/)

		await using host = await createHost({
			document: 'session',
			plugins: [
				plugin(DeclaredCategoryNode, { category: 'HostOverride' }),
				DeclaredCategoryNode.fork('east'),
				plugin(PlainNode, { category: 'Normalized' }),
			],
		})
		await host.start()
		const overview = await host.status()
		const byRef = new Map(
			overview.statuses.map((item) => [formatPluginNodeReference(item.address), item.category]),
		)
		expect(byRef.get(formatPluginNodeReference(DeclaredCategoryNode.nodeAddress()))).toBe(
			'HostOverride',
		)
		expect(
			byRef.get(formatPluginNodeReference(DeclaredCategoryNode.fork('east').nodeAddress())),
		).toBe('HostOverride')
		expect(byRef.get(formatPluginNodeReference(PlainNode.nodeAddress()))).toBe('Normalized')
	})
})
