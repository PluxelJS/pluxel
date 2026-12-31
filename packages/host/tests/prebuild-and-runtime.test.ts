import { describe, expect, it } from 'vitest'
import { BasePlugin, definePrebuild, Plugin, type HostRuntime } from '@pluxel/core'
import { __bindApplicationPrebuild } from '@pluxel/core/toolchain'
import { createHost, defineHostApplication, startHost } from '../src'
import { defineApplication } from '../src/application'
import { createWorkerHost, startWorkerHost } from '../src/cloudflare'
import { createEmbeddedHost, startEmbeddedHost } from '../src/embedded'

const DemoPrebuild = definePrebuild<{ readonly source: string; readonly count: number }>({
	id: '@pluxel-test/demo/artifact',
	parse(raw) {
		if (!raw || typeof raw !== 'object') throw new TypeError('Expected artifact object')
		const { source, count } = raw as { source?: unknown; count?: unknown }
		if (typeof source !== 'string' || typeof count !== 'number') {
			throw new TypeError('Invalid demo prebuild payload')
		}
		return Object.freeze({ source, count })
	},
})

@Plugin()
class RuntimeInspectorPlugin extends BasePlugin {
	observedRuntime!: HostRuntime
	observedPrebuild: { readonly source: string; readonly count: number } | undefined

	protected override init() {
		this.observedRuntime = this.ctx.runtime
		this.observedPrebuild = this.ctx.prebuild(DemoPrebuild)
	}

	read() {
		return {
			runtime: this.observedRuntime,
			prebuild: this.observedPrebuild,
		}
	}
}

describe('Host runtime topology and prebuild delivery across node, embedded, and cloudflare', () => {
	it('populates target and catalog topology accurately across all Host entry points', async () => {
		// 1. Node createHost / startHost -> target: 'node', catalog: 'open'
		await using nodeDirect = await createHost({
			document: 'session',
			policy: { defaultAutoStart: true },
			plugins: [RuntimeInspectorPlugin],
			prebuild: [DemoPrebuild.entry({ source: 'explicit-node', count: 3 })],
		})
		await nodeDirect.start()
		expect(nodeDirect.ctx.runtime).toEqual({ target: 'node', catalog: 'open' })
		expect(nodeDirect.ctx.prebuild(DemoPrebuild)).toEqual({ source: 'explicit-node', count: 3 })

		const nodeApp = __bindApplicationPrebuild(
			defineHostApplication(() => ({
				document: 'session',
				policy: { defaultAutoStart: true },
				plugins: [RuntimeInspectorPlugin],
			})),
			{
				[DemoPrebuild.id]: { source: 'compiler-node', count: 5 },
			},
		)
		await using nodeStarted = await startHost(nodeApp, { mode: 'test' })
		expect(nodeStarted.ctx.runtime).toEqual({ target: 'node', catalog: 'open' })
		expect(nodeStarted.ctx.prebuild(DemoPrebuild)).toEqual({ source: 'compiler-node', count: 5 })

		// 2. Embedded -> target: 'embedded', catalog: 'fixed'
		const embeddedApp = __bindApplicationPrebuild(
			defineApplication(() => ({
				document: 'session' as const,
				policy: { defaultAutoStart: true },
				plugins: [RuntimeInspectorPlugin],
			})),
			{
				[DemoPrebuild.id]: { source: 'compiler-embedded', count: 7 },
			},
		)
		await using embeddedStarted = await startEmbeddedHost(embeddedApp)
		expect(embeddedStarted.ctx.runtime).toEqual({ target: 'embedded', catalog: 'fixed' })
		expect(embeddedStarted.ctx.prebuild(DemoPrebuild)).toEqual({
			source: 'compiler-embedded',
			count: 7,
		})

		await using embeddedDirect = await createEmbeddedHost({
			document: 'session',
			plugins: [RuntimeInspectorPlugin],
		})
		expect(embeddedDirect.ctx.runtime).toEqual({ target: 'embedded', catalog: 'fixed' })

		// 3. Cloudflare Worker (startWorkerHost & createWorkerHost) -> target: 'cloudflare', catalog: 'fixed'
		const workerApp = __bindApplicationPrebuild(
			defineApplication(() => ({
				policy: { defaultAutoStart: true },
				plugins: [RuntimeInspectorPlugin],
			})),
			{
				[DemoPrebuild.id]: { source: 'compiler-cloudflare', count: 11 },
			},
		)
		await using startedWorker = await startWorkerHost(workerApp)
		const waitUntilTasks: Promise<unknown>[] = []
		const ctx = {
			waitUntil: (task: Promise<unknown>): void => {
				waitUntilTasks.push(task)
			},
		}

		const startedObservation = await startedWorker.run({ ctx }, async (sdk) => {
			const { instance } = await sdk.plugin(RuntimeInspectorPlugin).instance()
			return {
				sdkRuntime: sdk.ctx.runtime,
				sdkPrebuild: sdk.ctx.prebuild(DemoPrebuild),
				pluginRead: instance.read(),
			}
		})
		await Promise.all(waitUntilTasks)

		expect(startedObservation.sdkRuntime).toEqual({ target: 'cloudflare', catalog: 'fixed' })
		expect(startedObservation.sdkPrebuild).toEqual({ source: 'compiler-cloudflare', count: 11 })
		expect(startedObservation.pluginRead).toEqual({
			runtime: { target: 'cloudflare', catalog: 'fixed' },
			prebuild: { source: 'compiler-cloudflare', count: 11 },
		})

		await using lazyWorker = createWorkerHost(workerApp)
		const lazyObservation = await lazyWorker.run({ ctx }, async (sdk) => {
			const { instance } = await sdk.plugin(RuntimeInspectorPlugin).instance()
			return instance.read()
		})
		await Promise.all(waitUntilTasks)
		expect(lazyObservation).toEqual({
			runtime: { target: 'cloudflare', catalog: 'fixed' },
			prebuild: { source: 'compiler-cloudflare', count: 11 },
		})
	})
})
