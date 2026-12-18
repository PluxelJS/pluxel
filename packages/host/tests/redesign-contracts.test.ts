import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	BasePlugin,
	DetachedPluginTargetError,
	Plugin,
	definePluginRef,
	type PluginInit,
	type PluginNodeAddress,
} from '@pluxel/core'
import { requireVaultHost } from '@pluxel/core/internal'
import { createPluginControlReference } from '@pluxel/core/internal/control-reference'
import { newMessagePortRpcSession } from 'capnweb'
import * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import {
	createHost,
	defineHostApplication,
	fromEnv,
	fromFile,
	inlineSecret,
	plugin,
	startHost,
} from '../src/index'
import { defineApplication as definePortableApplication } from '../src/application'
import { createWorkerHost } from '../src/cloudflare'
import { setHostCatalogProvenance } from '../src/internal'
import { createScriptScope, ScriptExecutor } from '../src/agent-runtime'
import {
	createScriptControlClient,
	createScriptControlTarget,
	type ScriptConnectionTarget,
} from '../src/agent/transport'
import type { ScriptControlTarget } from '../src/script-control'
import { createDocumentStorage } from './support/document-storage'

const CounterSchema = v.object({
	label: v.optional(v.string(), 'schema-default'),
	meta: v.optional(v.object({ tag: v.string() })),
})

let counterStarts = 0

@Plugin()
class RedesignCounter extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof CounterSchema
	readonly config = this.$use.config(CounterSchema)
	init(init: PluginInit) {
		counterStarts++
		init.onConfigUpdate(this.config, () => {})
	}
	readLabel() {
		return this.config.label
	}
}

const RedesignCounterRef = definePluginRef<RedesignCounter>()

@Plugin()
class PlainUnconfigured extends BasePlugin {
	ping() {
		return 'pong'
	}
}

export abstract class ServiceToken extends BasePlugin {
	abstract tag(): string
}

@Plugin({ provides: ServiceToken })
class DefaultServiceImpl extends ServiceToken {
	tag() {
		return 'default-impl'
	}
}

describe('Phase 3 redesign contracts', () => {
	it('enforces honest pre-start: reads never silently boot, mutations fail fast before start()', async () => {
		counterStarts = 0
		const disk = createDocumentStorage()
		await using host = await createHost({
			plugins: [
				plugin(RedesignCounter, {
					autoStart: true,
					config: { label: 'declared' },
				}),
				plugin(DefaultServiceImpl),
			],
			document: { storage: () => disk },
		})

		expect(host.catalog().revision).toBe(0)
		expect(host.catalog().entries).toEqual([])
		const preStatus = await host.status()
		expect(Object.isFrozen(preStatus)).toBe(true)
		expect(preStatus.catalogRevision).toBe(0)
		expect(preStatus.policyRevision).toBe(0)
		expect(preStatus.summary.running).toBe(0)
		expect(counterStarts).toBe(0)

		expect(await host.config.get(RedesignCounter)).toMatchObject({
			ok: true,
			config: { label: 'declared' },
			application: 'deferred',
		})
		expect(
			await host.config.validate(RedesignCounter, { set: { label: 'preview' } }),
		).toMatchObject({
			ok: true,
			managedInput: { label: 'preview' },
			config: { label: 'declared' },
			shadowedPaths: [['label']],
		})
		expect(await host.policy.get()).toMatchObject({ ok: true })
		expect(await host.policy.validate({ startConcurrency: 2 })).toMatchObject({ ok: true })
		expect(host.deployment.status().document.state).toBe('confirmed')
		expect(await host.deployment.previewPending()).toBeNull()
		expect(counterStarts).toBe(0)
		expect(host.catalog().revision).toBe(0)

		// Surface separation checks
		expect('status' in host.config).toBe(false)
		expect('reload' in host.config).toBe(false)
		expect('previewPending' in host.config).toBe(false)
		expect('previewPendingDeployment' in host.deployment).toBe(false)
		expect('setAutoStart' in host).toBe(false)
		expect('setProviderDefault' in host).toBe(false)
		expect('setDependencyOverride' in host).toBe(false)

		const fork = RedesignCounter.fork('east')
		for (const call of [
			() => host.startNode(RedesignCounter),
			() => host.stopNode(RedesignCounter),
			() => host.restartNode(RedesignCounter),
			() => host.updateCatalog([RedesignCounter]),
			() => host.config.patch(RedesignCounter, { set: { label: 'x' } }),
			() => host.config.apply(RedesignCounter, 1),
			() => host.config.reset(RedesignCounter),
			() => host.policy.patch({ startConcurrency: 2 }),
			() => host.policy.reset(['startConcurrency']),
			() => host.policy.setAutoStart({ node: RedesignCounter, autoStart: false }),
			() => host.policy.setProviderDefault({ token: ServiceToken, provider: DefaultServiceImpl }),
			() =>
				host.policy.setDependencyOverride({
					consumer: RedesignCounter,
					token: ServiceToken,
					provider: DefaultServiceImpl,
				}),
			() => host.forks.ensure(fork),
			() => host.forks.remove(fork),
			() => host.deployment.reload(),
		]) {
			await expect(call()).rejects.toThrow(/before host\.start\(\) completes/)
		}
		expect(counterStarts).toBe(0)

		await host.start()
		expect(counterStarts).toBe(1)
		const runningStatus = await host.status()
		expect(runningStatus.catalogRevision).toBe(1)
		expect(runningStatus.summary.running).toBe(1)

		await host.close()
		expect(() => host.catalog()).toThrow(/closed/)
	})

	it('does not silently inherit default node config into forks', async () => {
		await using host = await createHost({
			document: 'session',
			plugins: [
				plugin(RedesignCounter, { config: { label: 'default-only' } }),
				RedesignCounter.fork('bare'),
				plugin(RedesignCounter.fork('explicit'), { config: { label: 'fork-explicit' } }),
			],
		})
		await host.start()
		expect(await host.config.get(RedesignCounter)).toMatchObject({
			ok: true,
			config: { label: 'default-only' },
		})
		expect(await host.config.get(RedesignCounter.fork('bare'))).toMatchObject({
			ok: true,
			config: { label: 'schema-default' },
		})
		expect(await host.config.get(RedesignCounter.fork('explicit'))).toMatchObject({
			ok: true,
			config: { label: 'fork-explicit' },
		})
	})

	it('splits fork conflict codes into policy_revision_conflict, config_revision_conflict and fork_config_mismatch', async () => {
		const disk = createDocumentStorage()
		await using host = await createHost({
			plugins: [plugin(RedesignCounter)],
			document: { storage: () => disk },
		})
		await host.start()
		const fork = RedesignCounter.fork('east')

		await expect(
			host.forks.ensure(fork, { expectedManagedRevision: 'stale-policy' }),
		).resolves.toMatchObject({
			ok: false,
			code: 'policy_revision_conflict',
			state: 'unchanged',
		})

		await expect(
			host.forks.ensure(fork, {
				config: { label: 'v1' },
				expectedConfigManagedRevision: 'stale-config',
			}),
		).resolves.toMatchObject({
			ok: false,
			code: 'config_revision_conflict',
			state: 'unchanged',
		})

		await expect(host.forks.ensure(fork, { config: { label: 'v1' } })).resolves.toMatchObject({
			ok: true,
		})
		await expect(host.forks.ensure(fork, { config: { label: 'v2' } })).resolves.toMatchObject({
			ok: false,
			code: 'fork_config_mismatch',
			state: 'unchanged',
		})
	})

	it('honors AbortSignal on Host, ScriptSdk and ScriptControlClient operations and validates updateCatalog options', async () => {
		await using host = await createHost({
			plugins: [plugin(RedesignCounter)],
			document: 'session',
		})
		const aborted = AbortSignal.abort(new Error('already cancelled'))
		await expect(host.start({ signal: aborted })).rejects.toThrow('already cancelled')
		await expect(host.status({ signal: aborted })).rejects.toThrow('already cancelled')
		await host.start()
		await expect(host.startNode(RedesignCounter, { signal: aborted })).rejects.toThrow(
			'already cancelled',
		)
		await expect(host.stopNode(RedesignCounter, { signal: aborted })).rejects.toThrow(
			'already cancelled',
		)
		await expect(host.restartNode(RedesignCounter, { signal: aborted })).rejects.toThrow(
			'already cancelled',
		)
		await expect(host.updateCatalog([RedesignCounter], { signal: aborted })).rejects.toThrow(
			'already cancelled',
		)
		await expect(
			host.updateCatalog([RedesignCounter], {
				onGraphCommitted: (() => 'not-undefined') as never,
			}),
		).rejects.toThrow(/must return undefined/)

		await using scope = createScriptScope({ ctx: host.ctx })
		await expect(
			scope.sdk.plugin(RedesignCounter).start({ signal: aborted }),
		).rejects.toMatchObject({ details: { code: 'cancelled' } })
		await expect(
			scope.sdk.deployment.reload({ expectedRevision: 'r1', signal: aborted }),
		).rejects.toMatchObject({ details: { code: 'cancelled' } })
		await expect(scope.sdk.deployment.reload('positional' as never)).rejects.toThrow(/plain object/)
		await expect(scope.sdk.deployment.reload({} as never)).rejects.toThrow(
			/deployment preview revision is required/,
		)

		// ScriptControlClient.result({ waitMs, signal })
		const gate = Promise.withResolvers<void>()
		await using executor = new ScriptExecutor({
			instanceId: 'sig-owner',
			async execute() {
				await gate.promise
				return { done: true }
			},
		})
		const target = createScriptControlTarget({
			executor,
			subject: 'tester',
			assertAuthorized() {},
			describe: () => ({}),
		})
		const { port1, port2 } = new MessageChannel()
		const server = newMessagePortRpcSession(port1, target)
		const remote = newMessagePortRpcSession<ScriptConnectionTarget & ScriptControlTarget>(port2)
		using client = createScriptControlClient(remote.dup(), { instanceId: 'sig-owner' })
		try {
			await executor.submit(
				{
					runId: 'wait-signal',
					code: {
						kind: 'project',
						file: '/x.ts',
						exportName: 'default',
						sourceHash: 'a'.repeat(64),
					},
				},
				'tester',
			)
			const controller = new AbortController()
			const pending = client.result('wait-signal', { waitMs: 1000, signal: controller.signal })
			controller.abort(new Error('client cancelled wait'))
			await expect(pending).rejects.toThrow('client cancelled wait')
			gate.resolve()
			await expect(client.result('wait-signal', { waitMs: 1000 })).resolves.toMatchObject({
				state: 'succeeded',
				value: { done: true },
			})
		} finally {
			gate.resolve()
			remote[Symbol.dispose]()
			server[Symbol.dispose]()
			target[Symbol.dispose]()
			port1.close()
			port2.close()
		}
	})

	it('rejects detached targets across Host and ScriptSdk, checks forkable contract, and accepts targets in vault.provision', async () => {
		const fork = RedesignCounter.fork('east')
		const detachedFork = { ...fork }
		const mismatchedDescriptor = createPluginControlReference({
			format: 3,
			definition: RedesignCounter.definitionAddress(),
			forkable: false,
			contracts: { config: `sha256:${'a'.repeat(64)}`, instance: `sha256:${'b'.repeat(64)}` },
		})
		const detachedDescriptor = { ...mismatchedDescriptor }

		await expect(
			createHost({
				plugins: [
					plugin(PlainUnconfigured, {
						dependencyOverrides: [{ token: ServiceToken, provider: detachedFork as never }],
					}),
				],
			}),
		).rejects.toBeInstanceOf(DetachedPluginTargetError)

		await expect(
			createHost({
				externalPlugins: [{ target: detachedDescriptor as never }],
			}),
		).rejects.toBeInstanceOf(DetachedPluginTargetError)

		await using host = await createHost({
			document: 'session',
			coreConfig: { vault: { backend: 'encrypted' } },
			plugins: [plugin(RedesignCounter, { autoStart: true }), RedesignCounter.fork('east')],
		})
		setHostCatalogProvenance(
			host.ctx,
			new Map([
				[
					RedesignCounter,
					{
						control: {
							state: 'available',
							format: 3,
							forkable: true,
							contracts: {
								config: `sha256:${'a'.repeat(64)}`,
								instance: `sha256:${'b'.repeat(64)}`,
							},
						},
					},
				],
			]),
		)
		await host.start()

		await expect(host.startNode(detachedFork as never)).rejects.toBeInstanceOf(
			DetachedPluginTargetError,
		)
		await expect(host.config.get(detachedFork as never)).rejects.toBeInstanceOf(
			DetachedPluginTargetError,
		)
		await expect(
			host.policy.setAutoStart({ node: detachedFork as never, autoStart: true }),
		).rejects.toBeInstanceOf(DetachedPluginTargetError)
		await expect(host.forks.ensure(detachedFork as never)).rejects.toBeInstanceOf(
			DetachedPluginTargetError,
		)

		await using scope = createScriptScope({ ctx: host.ctx })
		expect(() => scope.sdk.plugin(detachedFork as never)).toThrow(DetachedPluginTargetError)
		expect(() => scope.sdk.plugin(detachedDescriptor as never)).toThrow(DetachedPluginTargetError)

		// Plain address has no instance() stub, and ref.address degrades to plain address
		const typedRef = scope.sdk.plugin(RedesignCounter)
		const degradedRef = scope.sdk.plugin(typedRef.address)
		expect('instance' in typedRef).toBe(true)
		expect('instance' in degradedRef).toBe(false)

		// Descriptor with forkable: false against forkable: true plugin fails contract verification
		await expect(
			scope.sdk.plugin(mismatchedDescriptor as never).config.get(),
		).rejects.toMatchObject({
			details: { code: 'control_contract_mismatch' },
		})

		// sdk.vault.provision accepts PluginNodeTarget directly
		await expect(
			scope.sdk.vault.provision({
				owner: RedesignCounter.fork('east'),
				kind: 'kv',
				action: 'set',
				key: 'apiKey',
				value: 'secret-val',
			}),
		).resolves.toBeUndefined()
		expect(
			await requireVaultHost(host.ctx)
				.forScope({ owner: RedesignCounter.fork('east').nodeAddress() })
				.kv()
				.get('apiKey'),
		).toMatchObject({ exists: true, value: 'secret-val' })
	})

	it('rejects trimTrailingNewline on JSON layers/fields, rejects auto format, and reports specific checkSource fields', async () => {
		expect(() => fromEnv('X', { format: 'auto' } as never)).toThrow(/format/)
		expect(() => fromFile('a.json', { format: 'auto' } as never)).toThrow(/format/)
		expect(() => inlineSecret(undefined as never)).toThrow(/invalid_binding|defined/)

		const root = await mkdtemp(join(tmpdir(), 'pluxel-redesign-files-'))
		try {
			const jsonFile = join(root, 'layer.json')
			await writeFile(jsonFile, JSON.stringify({ label: 'from-file', meta: { tag: 'x' } }) + '\n')
			await expect(
				createHost({
					document: 'session',
					plugins: [
						plugin(RedesignCounter, {
							config: fromFile(jsonFile, { trimTrailingNewline: true }) as never,
						}),
					],
				}),
			).rejects.toMatchObject({ code: 'invalid_binding' })
			await expect(
				createHost({
					document: 'session',
					plugins: [
						plugin(RedesignCounter, {
							config: {
								meta: fromFile(jsonFile, { trimTrailingNewline: true }) as never,
							},
						}),
					],
				}),
			).rejects.toMatchObject({ code: 'invalid_binding' })
		} finally {
			await rm(root, { recursive: true, force: true })
		}

		expect(() => fromEnv('')).toThrow(/environment variable name/)
		expect(() => fromEnv('123BAD')).toThrow(/valid identifier/)
		expect(() => fromEnv('OK', { optional: 'yes' as never })).toThrow(/options\.optional/)
		expect(() => fromFile('')).toThrow(/file path/)
		expect(() => fromFile('a.txt', { trimTrailingNewline: 'yes' as never })).toThrow(
			/options\.trimTrailingNewline/,
		)
		expect(() => fromFile('a.txt', { unknownOpt: true } as never)).toThrow(/unknownOpt/)
	})

	it('supports typed bindings in defineHostApplication + startHost, PortableApplicationFactory -> startHost, and WorkerHost.updateCatalog', async () => {
		const app = defineHostApplication<{ label: string }>((startup) => ({
			document: 'session',
			plugins: [
				plugin(RedesignCounter, {
					autoStart: true,
					config: {
						label: `${startup.bindings.label}:${startup.mode}:${startup.env.REGION ?? ''}`,
					},
				}),
			],
		}))
		await using host = await startHost(app, {
			mode: 'test',
			env: { REGION: 'eu' },
			bindings: { label: 'bound' },
		})
		expect(await host.config.get(RedesignCounter)).toMatchObject({
			ok: true,
			config: { label: 'bound:test:eu' },
		})

		const portable = definePortableApplication(({ env }) => ({
			document: 'session',
			policy: { defaultAutoStart: true },
			plugins: [
				plugin(RedesignCounter, { config: { label: `portable:${env.REGION ?? ''}` } }),
				PlainUnconfigured,
			],
		}))
		await using portableHost = await startHost(portable, { env: { REGION: 'ap' } })
		expect(await portableHost.config.get(RedesignCounter)).toMatchObject({
			ok: true,
			config: { label: 'portable:ap' },
		})
		const portableStatus = await portableHost.status()
		expect(portableStatus.summary.running).toBe(2)

		const worker = createWorkerHost(() => ({ plugins: [PlainUnconfigured] }))
		try {
			expect(await worker.updateCatalog(() => [PlainUnconfigured])).toBeUndefined()
			await expect(
				worker.updateCatalog(() => [PlainUnconfigured], {
					onGraphCommitted: (() => 123) as never,
				}),
			).rejects.toThrow(/must return undefined/)
		} finally {
			await worker.close()
		}
	})

	it('supports bare classes, flat forks, fork-without-default rejection, duplicate node rejection, and policy.defaultAutoStart', async () => {
		// Rejects fork without its corresponding default node registered in plugins
		await expect(
			createHost({
				document: 'session',
				plugins: [RedesignCounter.fork('orphan')],
			}),
		).rejects.toThrow(/requires default node/)

		// Rejects plain { plugin: ... } objects
		await expect(
			createHost({
				document: 'session',
				plugins: [{ plugin: PlainUnconfigured } as never],
			}),
		).rejects.toThrow(/Plugin constructor, Plugin\.fork\(id\), or plugin\(\) declaration/)

		// Rejects duplicate default node and duplicate fork node
		await expect(
			createHost({
				document: 'session',
				plugins: [PlainUnconfigured, plugin(PlainUnconfigured, { autoStart: true })],
			}),
		).rejects.toThrow(/plugins\[1\] duplicates plugins\[0\]/)
		await expect(
			createHost({
				document: 'session',
				plugins: [
					RedesignCounter,
					RedesignCounter.fork('east'),
					plugin(RedesignCounter.fork('east'), { autoStart: true }),
				],
			}),
		).rejects.toThrow(/plugins\[2\] duplicates plugins\[1\]/)

		// Rejects non-boolean policy.defaultAutoStart
		await expect(
			createHost({
				document: 'session',
				policy: { defaultAutoStart: 'yes' as never },
				plugins: [PlainUnconfigured],
			}),
		).rejects.toThrow(/policy\.defaultAutoStart must be a boolean/)

		// Rejects bare PluginRef as externalPlugins[].target and deploy on default target
		await expect(
			createHost({
				document: 'session',
				externalPlugins: [{ target: RedesignCounterRef as never }],
			}),
		).rejects.toThrow(/externalPlugins\[0\]\.target must be a Plugin node target/)
		await expect(
			createHost({
				document: 'session',
				externalPlugins: [{ target: RedesignCounterRef.nodeAddress(), deploy: false } as never],
			}),
		).rejects.toThrow(/deploy is only supported on fork targets/)

		// Supports defaultAutoStart: true on plugins while respecting autoStart: false, deploy: false, and externalPlugins isolation
		const disk = createDocumentStorage()
		await using host = await createHost({
			document: { storage: () => disk },
			policy: { defaultAutoStart: true },
			plugins: [
				PlainUnconfigured,
				plugin(RedesignCounter, { autoStart: false }),
				RedesignCounter.fork('east'),
				plugin(RedesignCounter.fork('staged'), {
					deploy: false,
					config: { label: 'predeclared' },
				}),
			],
			externalPlugins: [
				{ target: DefaultServiceImpl.nodeAddress() },
				{ target: RedesignCounterRef.nodeAddress('ext-fork'), config: { label: 'ext' } },
			],
		})
		await host.start()
		const overview = await host.status()
		const stateOf = (node: PluginNodeAddress) =>
			overview.statuses.find(
				(s) =>
					s.address.definition.exportName === node.definition.exportName &&
					s.address.variant === node.variant &&
					(node.variant !== 'fork' ||
						(s.address.variant === 'fork' && s.address.forkId === node.forkId)),
			)
		expect(stateOf(PlainUnconfigured.nodeAddress())?.lifecycleState).toBe('running')
		expect(stateOf(RedesignCounter.nodeAddress())?.lifecycleState).toBe('stopped')
		expect(stateOf(RedesignCounter.fork('east').nodeAddress())?.lifecycleState).toBe('running')
		// staged fork has deploy: false -> not deployed (unavailable) and not auto-started, yet config is pre-declared
		expect(stateOf(RedesignCounter.fork('staged').nodeAddress())).toMatchObject({
			availability: 'unavailable',
			autoStart: false,
			desiredState: 'stopped',
			lifecycleState: 'stopped',
		})
		// externalPlugins do NOT inherit defaultAutoStart
		const policySnap = await host.policy.get()
		if (policySnap.ok === false) throw new Error(policySnap.message)
		expect(policySnap.effective.autoStart).toEqual([
			PlainUnconfigured.nodeAddress(),
			RedesignCounter.fork('east').nodeAddress(),
		])
		expect(policySnap.effective.forks).toContainEqual(RedesignCounter.fork('east').nodeAddress())
		expect(policySnap.effective.forks).not.toContainEqual(
			RedesignCounter.fork('staged').nodeAddress(),
		)
		// Once the staged fork is explicitly deployed, its pre-declared config becomes active
		expect(await host.forks.ensure(RedesignCounter.fork('staged'))).toMatchObject({ ok: true })
		expect(await host.config.get(RedesignCounter.fork('staged'))).toMatchObject({
			ok: true,
			config: { label: 'predeclared' },
		})
		// sdk.deployment.previewPending works too
		await using scope = createScriptScope({ ctx: host.ctx })
		expect(await scope.sdk.deployment.previewPending()).toBeNull()
	})
})
