import { BasePlugin, PLUXEL_SPEC, Plugin } from '@pluxel/core'
import { requireStateHost } from '@pluxel/core/internal'
import { writeFileAtomic } from '@pluxel/core/fs'
import { IndexedDB } from '@pluxel/core/fs/browser'
import {
	plugin,
	createEmbeddedHost,
	type EmbeddedHostOptions,
	type PluginHost,
} from '@pluxel/host/embedded'
import * as v from 'valibot'

let running: Awaited<ReturnType<Owner['openStorage']>>
const ownerSchema = v.object({ label: v.optional(v.pipe(v.string(), v.trim()), 'initial') })

@Plugin()
class Owner extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: ownerSchema } as const
	readonly config = this.$use.config(ownerSchema)
	protected override async init() {
		running = await this.openStorage()
	}
	async openStorage() {
		const store = await this.ctx.state.open({ value: 0, stale: false }, { durable: true })
		const files = await this.ctx.fs()
		return { owner: this, store, files }
	}
}

export async function run() {
	const storeName = 'pluxel-built-in-' + crypto.randomUUID()
	const owner = Owner.nodeAddress()
	const options = {
		plugins: [plugin(Owner)],
		coreConfig: {
			zenfs: { mounts: { '/': { backend: IndexedDB, storeName } }, durableMounts: ['/'] },
		},
	} satisfies EmbeddedHostOptions
	let host: PluginHost | undefined
	try {
		host = await createEmbeddedHost(options)
		await host.start()
		const patched = await host.config.patch(owner, { set: { label: ' 已保存😀 ' } })
		if (patched.ok === false) throw new Error(patched.message)
		await host.startNode(owner)
		running.store.setState((previous) => ({ ...previous, value: 42 }))
		await running.owner.ctx.state.flush()
		await writeFileAtomic(running.files, 'owner.txt', 'OWNER-FILE')
		const { store: staleStore, files: staleFiles } = running
		await host.close()
		let closed: unknown
		try {
			await staleFiles.readFile('owner.txt')
		} catch (error) {
			if (!error || typeof error !== 'object' || !('code' in error)) throw error
			closed = error.code
		}
		staleStore.setState((previous) => ({ ...previous, stale: true }))
		host = await createEmbeddedHost(options)
		const config = await host.config.get(owner)
		if (config.ok === false) throw new Error(config.message)
		const beforeStart = {
			stores: requireStateHost(host.ctx)
				.status()
				.filter((item) => item.identity.kind === 'plugin').length,
			label: config.config.label,
			application: config.application,
		}
		await host.start()
		await host.startNode(owner)
		const reopened = {
			label: running.owner.config.label,
			value: running.store.state.value,
			file: await running.files.readFile('owner.txt', 'utf8'),
		}
		return {
			beforeStart,
			reopened,
			closed,
			stalePersisted: running.store.state.stale,
			execution: typeof document === 'undefined' ? 'worker' : 'window',
			nodeGlobals:
				typeof process !== 'undefined' ||
				typeof Buffer !== 'undefined' ||
				typeof require !== 'undefined',
		}
	} finally {
		await host?.close()
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(storeName)
			request.onsuccess = () => resolve()
			request.onerror = () => reject(request.error)
			request.onblocked = () => reject(new Error('Host leaked an IDB connection'))
		})
	}
}
