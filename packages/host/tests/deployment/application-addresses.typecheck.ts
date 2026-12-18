import { expectTypeOf } from 'vitest'
import {
	BasePlugin,
	definePluginRef,
	type PluginDefaultNodeAddress,
	type PluginForkNodeAddress,
} from '@pluxel/core'
import {
	plugin,
	defineHostApplication,
	startHost,
	type HostPluginDeclaration,
	type HostExternalPluginEntry,
} from '@pluxel/host'
import type { PluginDescriptor } from '@pluxel/agent-sdk/host'
import * as v from 'valibot'

const WorkerSchema = v.object({ workers: v.optional(v.number(), 1) })
declare class Worker extends BasePlugin {
	static readonly forkable = true
	declare static readonly $spec: typeof WorkerSchema
}
declare const generated: PluginDescriptor<{ workers?: number }, { workers: number }, Worker, true>
declare const discovered: PluginDefaultNodeAddress
declare const discoveredFork: PluginForkNodeAddress
const WorkerRef = definePluginRef<Worker>()

defineHostApplication(() => ({
	plugins: [Worker, plugin(Worker.fork('east'), { autoStart: true, config: { workers: 2 } })],
}))
defineHostApplication<{ region: string }>(({ bindings, env }) => {
	expectTypeOf(bindings.region).toEqualTypeOf<string>()
	expectTypeOf(env.PLUXEL_WORKBENCH).toEqualTypeOf<'true' | 'false' | undefined>()
	return {
		sources: [{ directory: './plugins', include: ['*.mjs'] }],
		externalPlugins: [
			{ target: generated.nodeAddress(), autoStart: true },
			{ target: generated.fork('east'), config: { workers: 3 } },
			{ target: WorkerRef.nodeAddress(), autoStart: true },
			{ target: WorkerRef.nodeAddress('west'), deploy: false, config: { workers: 4 } },
			{ target: discovered, autoStart: true },
			{ target: discoveredFork, deploy: true },
		],
	}
})

// @ts-expect-error Only constructors or PluginForks belong in the plugins declaration.
const invalidPlugin: HostPluginDeclaration = { plugin: generated }
// @ts-expect-error External plugin entries take node targets, not strings.
const invalidTarget: HostExternalPluginEntry = { target: 'Worker' }
// @ts-expect-error Bare PluginRef cannot be passed as an externalPlugins target.
const invalidRefTarget: HostExternalPluginEntry = { target: WorkerRef }
// @ts-expect-error A configuration-only fork cannot request startup.
const invalidFork: HostExternalPluginEntry = {
	target: WorkerRef.nodeAddress('east'),
	deploy: false,
	autoStart: true,
}
void [invalidPlugin, invalidTarget, invalidRefTarget, invalidFork]

import {
	defineApplication as definePortableApplication,
	plugin as portablePlugin,
	installOwnerViewService,
	installRootService,
	installScopeService,
} from '@pluxel/host/application'
import { startEmbeddedHost } from '@pluxel/host/embedded'
import { createWorkerHost, startWorkerHost } from '@pluxel/host/cloudflare'

const shared = definePortableApplication(({ env }) => ({
	plugins: env.WORKERS === '1' ? [portablePlugin(Worker)] : [],
}))
void startHost(shared, { env: { WORKERS: '1' } })
void startEmbeddedHost(shared, { env: { WORKERS: '1' } })
const worker = createWorkerHost(shared)
void startWorkerHost(shared, { env: { WORKERS: '1' } })
// @ts-expect-error An external document provider needs an event to perform I/O.
void startWorkerHost(shared, { documents: {} })
declare const ctx: { waitUntil(work: Promise<unknown>): void }
void worker.run({ ctx, env: { WORKERS: '0' } }, () => 1)
void worker.run(
	{ ctx, signal: new AbortController().signal, responseBody: 'scope' },
	() => new Response(),
)
// @ts-expect-error Resource handles belong to the event callback.
void startEmbeddedHost(shared, { bindings: { id: 1 } })
// @ts-expect-error Core facilities belong to the application declaration.
void startEmbeddedHost(shared, { coreConfig: {} })
// @ts-expect-error Worker creation only accepts resolved deployment bindings.
void createWorkerHost(shared, { coreConfig: {} })
// @ts-expect-error The operation scope owns cancellation.
void startEmbeddedHost(shared, { signal: AbortSignal.abort() })
// @ts-expect-error Saved configuration and policy have independent precedence.
definePortableApplication(() => ({ inputMode: 'saved-first' }))
// @ts-expect-error Deployment inputs only admit strings or undefined.
void worker.run({ ctx, env: { DATABASE: { read() {} } } }, () => 1)
// @ts-expect-error Worker event admission requires the native event context.
void worker.run({}, () => 1)
// @ts-expect-error A retained response body needs its disconnect signal.
void worker.run({ ctx, responseBody: 'scope' }, () => new Response())
// @ts-expect-error A source directory requires the Node module loader.
void startEmbeddedHost(defineHostApplication(() => ({ sources: [{ directory: './plugins' }] })))
const withZenFS = definePortableApplication(() => ({ coreConfig: { zenfs: {} } }))
// @ts-expect-error A Worker's application cannot configure ZenFS.
void createWorkerHost(withZenFS)
// @ts-expect-error Worker module startup also excludes ZenFS.
void startWorkerHost(withZenFS)

// The same Core facilities are typed on service contexts in every application runtime.
type CoreInstallers = typeof import('@pluxel/core/host')
expectTypeOf(installRootService).toEqualTypeOf<CoreInstallers['installRootService']>()
expectTypeOf(installScopeService).toEqualTypeOf<CoreInstallers['installScopeService']>()
expectTypeOf(installOwnerViewService).toEqualTypeOf<CoreInstallers['installOwnerViewService']>()
// @ts-expect-error Portable applications receive the deployment environment.
definePortableApplication((startup) => ({ name: startup.root }))
// @ts-expect-error Reject extra fields even alongside valid portable options.
definePortableApplication(() => ({ plugins: [], typo: true }))
