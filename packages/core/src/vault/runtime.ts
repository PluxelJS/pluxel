import type { Context, RootContext } from '../context/Context'
import type { FsService } from '../fs/service'
import { parsePluginNodeAddress } from '../plugins/runtime/identity'
import type { VaultService } from './service'
import type {
	VaultAdminApi,
	VaultBindingRecord,
	VaultBlobsHandle,
	VaultKvHandle,
	VaultNamespaceOptions,
	VaultServiceConfig,
	VaultStorageApi,
	VaultRecordSnapshot,
	VaultMetadataScope,
} from './types'
import { runVaultOperation } from './operation'
import { cloneJson } from './value'
import { snapshotVaultBindings } from './bindings'
import { namespaceFrom, blobFile, sealedBlobPath, validateKey, ownerNamespace } from './paths'
import { VaultError } from './error'

/** Owns lazy storage initialization and admits each complete operation through the owner gate. */
export class VaultRuntime {
	private loaded?: Promise<VaultService>
	private accessed = false
	private bindings: readonly VaultBindingRecord[] = []
	private readonly overlays = new Map<string, Map<string, VaultRecordSnapshot>>()
	private readonly views = new WeakMap<Context, VaultStorageApi>()
	private readonly listeners = new Set<() => void>()
	readonly admin: VaultAdminApi
	constructor(
		private readonly root: RootContext,
		private readonly config: Readonly<VaultServiceConfig>,
		private readonly filesystem: () => FsService,
	) {
		const run = <T>(use: (vault: VaultService) => Promise<T>) =>
			runVaultOperation(root, async () => use(await this.load()))
		this.admin = Object.freeze({
			preflight: () =>
				run(async (v) => {
					await v.prepare()
					return v.describe()
				}),
			describe: () => run((v) => v.describe()),
			unlock: () => run((v) => v.unlock()),
			rekey: () => run((v) => v.rekey()),
			ensureHostKey: () => run((v) => v.ensureHostKey()),
			setDeployRecipients: (recipients: string[]) => {
				const r = [...recipients]
				return run(async (v) => {
					await v.rekey(r)
					return v.describe()
				})
			},
			generateDeployKey: () =>
				runVaultOperation(root, async () => {
					const { generateDeployKey } = await import('./service')
					return generateDeployKey()
				}),
			onUnlock: (listener: () => void) => {
				this.listeners.add(listener)
				return () => {
					this.listeners.delete(listener)
				}
			},
			metadata: async ({ owner, namespace, kv, blobs }: VaultMetadataScope) => {
				if (
					(kv !== undefined && typeof kv !== 'boolean') ||
					(blobs !== undefined && typeof blobs !== 'boolean') ||
					(kv !== true && blobs !== true)
				)
					throw new VaultError('INVALID_CONFIG', 'Select KV or blobs for Vault metadata.')
				const id = ownerNamespace(parsePluginNodeAddress(owner), namespace)
				return run(async (v) => {
					await v.prepare()
					return v.metadata(id, { kv, blobs })
				})
			},
		})
	}
	installBindings(records: readonly VaultBindingRecord[]): void {
		if (this.loaded || this.accessed)
			throw new TypeError('[core.vault] Deployment bindings are fixed before use')
		this.bindings = snapshotVaultBindings([...this.bindings, ...records])
		for (const r of this.bindings) {
			const id = ownerNamespace(r.owner, r.namespace)
			const index = this.overlays.get(id) ?? new Map()
			index.set(
				r.key,
				Object.freeze({
					key: r.key,
					exists: r.value !== undefined,
					value: r.value,
					revision: 1,
					source: r.source,
					writable: false,
				}),
			)
			this.overlays.set(id, index)
		}
	}
	private load(): Promise<VaultService> {
		return (this.loaded ??= (async () => {
			const { VaultService } = await import('./service')
			const store =
				this.config.backend === 'encrypted'
					? await this.filesystem().directory('services/vault', {
							writable: true,
							durable: this.config.durable,
						})
					: undefined
			const service = new VaultService(this.root, this.config, store, this.overlays, () => {
				for (const listener of this.listeners)
					queueMicrotask(() => {
						if (!this.listeners.has(listener)) return
						try {
							listener()
						} catch (error) {
							this.root.logger.error('Vault unlock listener failed', { error })
						}
					})
			})
			this.root.effects.defer(
				async () => {
					this.listeners.clear()
					await service.close()
					this.bindings = []
					this.overlays.clear()
				},
				{ tag: 'Vault', phase: 'shutdown' },
			)
			return service
		})().catch((error: unknown) => {
			this.loaded = undefined
			throw error
		}))
	}
	forOwner(owner: Context): VaultStorageApi {
		if (owner.root !== this.root)
			throw new TypeError('[core.vault] Context belongs to another root')
		const cached = this.views.get(owner)
		if (cached) return cached
		const run = <T>(action: (service: VaultService) => Promise<T>) =>
			runVaultOperation(owner, async () => {
				const service = await this.load()
				await service.prepare()
				return action(service)
			})
		const rejectWrite = () =>
			runVaultOperation(owner, async () => {
				throw new VaultError('READ_ONLY', 'Vault source is read-only.')
			})
		const writable = this.config.backend === 'encrypted'
		let defaultKv: VaultKvHandle | undefined
		const kv = (options?: VaultNamespaceOptions): VaultKvHandle => {
			if (!options && defaultKv) return defaultKv
			const id = namespaceFrom(owner, options)
			const bound = (key: string) => {
				this.accessed = true
				validateKey(key)
				return this.overlays.get(id)?.get(key)
			}
			let handle: VaultKvHandle | undefined
			const use = <T>(action: (k: VaultKvHandle) => Promise<T>) =>
				run((v) => action((handle ??= v.kv(owner, id))))
			const view = Object.freeze({
				get: async <T = unknown>(key: string) => {
					const r = bound(key)
					return r
						? runVaultOperation(owner, async () => r as VaultRecordSnapshot<T>)
						: use((k) => k.get<T>(key))
				},
				set: async (key, value, opts) => {
					if (bound(key) || !writable) return rejectWrite()
					const input = cloneJson(value)
					const o = opts && { ...opts }
					return use((k) => k.set(key, input, o))
				},
				delete: async (key, opts) => {
					if (bound(key) || !writable) return rejectWrite()
					const o = opts && { ...opts }
					return use((k) => k.delete(key, o))
				},
				keys: (opts) => {
					const o = opts && { ...opts }
					return use((k) => k.keys(o))
				},
				batch: (action) => (writable ? use((k) => k.batch(action)) : rejectWrite()),
				watch: async <T = unknown>(
					key: string,
					listener: (r: VaultRecordSnapshot<T>) => void | Promise<void>,
				) => {
					const r = bound(key)
					return r
						? runVaultOperation(owner, async () =>
								Object.freeze({ snapshot: r as VaultRecordSnapshot<T>, dispose() {} }),
							)
						: use((k) => k.watch(key, listener))
				},
				watchPrefix: (prefix, listener) => use((k) => k.watchPrefix(prefix, listener)),
			} satisfies VaultKvHandle)
			if (!options) defaultKv = view
			return view
		}
		const blobs = (options?: VaultNamespaceOptions): VaultBlobsHandle => {
			const id = namespaceFrom(owner, options)
			return Object.freeze({
				list: () => run((v) => v.blobs(id).list()),
				open: (name: string) => {
					validateKey(name)
					const use = <T>(action: (b: ReturnType<VaultBlobsHandle['open']>) => Promise<T>) =>
						run((v) => action(v.blobs(id).open(name)))
					return Object.freeze({
						describe: () => ({
							path:
								this.config.backend === 'encrypted'
									? 'mount/' + blobFile(id, name)
									: sealedBlobPath(id, name),
						}),
						exists: () => use((b) => b.exists()),
						readBytes: () => use((b) => b.readBytes()),
						readText: () => use((b) => b.readText()),
						writeBytes: (bytes: Uint8Array) => {
							if (!writable) return rejectWrite()
							const copy = Uint8Array.from(bytes)
							return use((b) => b.writeBytes(copy))
						},
						writeText: (text: string) => (writable ? use((b) => b.writeText(text)) : rejectWrite()),
						remove: () => (writable ? use((b) => b.remove()) : rejectWrite()),
					})
				},
			})
		}
		const view = Object.freeze({
			kv,
			blobs,
			namespace: (name?: string) =>
				Object.freeze({
					name: namespaceFrom(owner, { namespace: name }),
					kv: () => kv({ namespace: name }),
					blobs: () => blobs({ namespace: name }),
				}),
			flush: () =>
				runVaultOperation(owner, async () => {
					const service = await this.loaded
					await service?.flush()
				}),
		})
		this.views.set(owner, view)
		return view
	}
}
