import type { StandardSchemaV1 } from '@standard-schema/spec'
import { resolvePluginNodeAddress } from '../internal/plugin-target'
import type { PluginNodeAddress } from '../plugins/runtime/identity'
import type { Context, RootContext } from '../context/Context'
import type { FsService } from '../fs/service'
import { isStandardSchemaV1, safeParseStandardSchema } from '../services/config/standardSchema'
import {
	snapshotVaultBindings,
	snapshotVaultList,
	snapshotVaultMetadataScope,
	snapshotVaultScope,
	validatePrefix,
	type VaultBindingRecord,
} from './bindings'
import { VaultError, vaultIo } from './error'
import { assertBytes, fileError } from './files'
import { checkVaultSignal, runVaultOperation } from './operation'
import { VAULT_IDENTITY_ENV, vaultLimits } from './options'
import { namespaceFrom, ownerNamespace, validateKey, validatePublicNamespace } from './paths'
import type { VaultService } from './service'
import type {
	VaultAdmin,
	VaultBlobHandle,
	VaultBlobsHandle,
	VaultKvHandle,
	VaultMetadataScope,
	VaultNamespaceOptions,
	VaultOperationOptions,
	VaultReadOptions,
	VaultRecordSnapshot,
	VaultScope,
	VaultScopeUsage,
	VaultConfig,
	VaultStorage,
} from './types'
import { cloneJson } from './value'

const CONFIG_NAMESPACE = '$config'
const DIRECTORY = 'services/vault'

type ConfigOverlayRecord = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'code'
	name?: string
	value: unknown
}>

/** Owns lazy storage initialization and admits each complete operation through the owner gate. */
export class VaultRuntime {
	private loaded?: Promise<VaultService>
	private input?: Readonly<VaultConfig>
	private accessed = false
	private bindings: readonly VaultBindingRecord[] = []
	private readonly configOverlays = new Map<string, readonly ConfigOverlayRecord[]>()
	private readonly overlays = new Map<string, Map<string, VaultRecordSnapshot>>()
	private readonly observedScopes = new Map<string, VaultScope>()
	private readonly views = new WeakMap<Context, VaultStorage>()
	private readonly listeners = new Set<() => void>()
	private readonly backend: VaultConfig['backend']
	private readonly limits: ReturnType<typeof vaultLimits>
	readonly admin: VaultAdmin

	constructor(
		private readonly root: RootContext,
		config: Readonly<VaultConfig>,
		private readonly filesystem: () => FsService,
	) {
		this.input = config
		this.backend = config.backend
		this.limits = vaultLimits(config.backend === 'encrypted' ? config.limits : undefined)
		root.effects.defer(
			async () => {
				const service = await this.loaded?.catch((): undefined => undefined)
				await service?.close()
				this.listeners.clear()
				this.bindings = []
				this.overlays.clear()
				this.configOverlays.clear()
				this.observedScopes.clear()
				this.input = undefined
			},
			{ tag: 'Vault', phase: 'shutdown' },
		)
		const identityEnv = config.deployIdentityEnv ?? VAULT_IDENTITY_ENV
		const run = <T>(
			options: VaultOperationOptions | undefined,
			use: (vault: VaultService) => Promise<T>,
		) => runVaultOperation(root, async () => use(await this.load()), options)
		this.admin = Object.freeze<VaultAdmin>({
			preflight: (options) => run(options, (v) => v.preflight(options?.signal)),
			describe: (options) =>
				run(options, async (v) => {
					const state = await v.describe()
					checkVaultSignal(options?.signal)
					return state
				}),
			unlock: (options) => run(options, (v) => v.unlock(options?.identity, options?.signal)),
			rekey: (options) => run(options, (v) => v.rekey(undefined, options?.signal)),
			ensureHostKey: (options) => run(options, (v) => v.ensureHostKey(options?.signal)),
			setDeployRecipients: (recipients, options) =>
				run(options, async (v) => {
					await v.rekey(recipients, options?.signal)
					return v.describe()
				}),
			generateDeployKey: (options) =>
				runVaultOperation(
					root,
					async () => {
						const [{ generateVaultDeployKey }, { auditVault }] = await Promise.all([
							import('./age'),
							import('./service'),
						])
						try {
							const key = await generateVaultDeployKey(identityEnv)
							checkVaultSignal(options?.signal)
							auditVault(root, 'generateVaultDeployKey', true, 'Vault deployment key generated.')
							return key
						} catch (error) {
							auditVault(
								root,
								'generateVaultDeployKey',
								false,
								'Vault deployment key could not be generated.',
								error,
							)
							throw error
						}
					},
					options,
				),
			onUnlock: (listener) => {
				if (typeof listener !== 'function')
					throw new VaultError('invalid_config', 'Vault unlock requires a listener.')
				this.listeners.add(listener)
				return () => {
					this.listeners.delete(listener)
				}
			},
			metadata: (scope, options) =>
				runVaultOperation(
					root,
					() => {
						const { owner, namespace, kv, blobs } = snapshotVaultMetadataScope(scope)
						const settings = snapshotVaultList(options)
						const id = ownerNamespace(owner, namespace)
						return this.use(settings, (service) => service.metadata(id, { kv, blobs }, settings))
					},
					options,
				),
			rotateDataKey: (options) => run(options, (v) => v.rotateDataKey(options?.signal)),
			rotateHostKey: (options) => run(options, (v) => v.rotateHostKey(options?.signal)),
			provision: (change, options) =>
				runVaultOperation(
					root,
					async () => {
						const { auditVault } = await import('./service')
						try {
							if (
								!change ||
								typeof change !== 'object' ||
								(change.kind !== 'kv' && change.kind !== 'blob') ||
								(change.action !== 'set' && change.action !== 'delete')
							)
								throw new VaultError('invalid_config', 'Invalid Vault provisioning operation.')
							const { owner: ownerTarget, namespace, key } = change
							const owner = resolvePluginNodeAddress(ownerTarget)
							validatePublicNamespace(namespace)
							this.recordScope({ owner, ...(namespace === undefined ? {} : { namespace }) })
							const storage = this.forScope({ owner, namespace })
							if (change.kind === 'kv') {
								const kv = storage.kv()
								if (change.action === 'set') await kv.set(key, change.value, options)
								else await kv.delete(key, options)
							} else {
								const blob = storage.blobs().open(key)
								if (change.action === 'set') await blob.writeBytes(change.bytes, options)
								else await blob.delete(options)
							}
							auditVault(root, 'provision', true, 'Vault credential change committed.')
						} catch (error) {
							auditVault(root, 'provision', false, 'Vault credential change failed.', error)
							throw error
						}
					},
					options,
				),
			exportSealed: (scopes, recipients, options) =>
				runVaultOperation(
					root,
					async () => {
						if (!Array.isArray(scopes) || scopes.length === 0 || !Array.isArray(recipients))
							throw new VaultError(
								'invalid_config',
								'Vault export requires scopes and deployment recipients.',
							)
						const selected = scopes.map(snapshotVaultScope)
						const distinct = new Set(
							selected.map(({ owner, namespace }) => ownerNamespace(owner, namespace)),
						)
						if (distinct.size !== selected.length)
							throw new VaultError('invalid_config', 'Vault export scopes must be unique.')
						const baseScopes = selected.slice()
						for (const { owner } of baseScopes) {
							const namespace = CONFIG_NAMESPACE
							const id = ownerNamespace(owner, namespace)
							if (distinct.has(id)) continue
							distinct.add(id)
							selected.push({ owner, namespace })
						}
						const keys = [...recipients]
						const service = await this.load()
						return service.exportSealed(selected, keys, options?.signal)
					},
					options,
				),
			verify: (options) => run(options, (v) => v.verify(options?.signal)),
			compact: (options) => run(options, (v) => v.compact(options?.signal)),
		})
	}

	installBindings(records: readonly VaultBindingRecord[]): void {
		if (this.loaded || this.accessed)
			throw new TypeError('[core.vault] Deployment bindings are fixed before use')
		this.bindings = snapshotVaultBindings([...this.bindings, ...records])
		for (const r of this.bindings) {
			const id = ownerNamespace(r.owner, r.namespace)
			this.recordScope({
				owner: r.owner,
				...(r.namespace === undefined ? {} : { namespace: r.namespace }),
			})
			const index = this.overlays.get(id) ?? new Map()
			index.set(
				r.key,
				Object.freeze({
					key: r.key,
					revision: 1,
					source: r.source,
					writable: false,
					...(r.value === undefined
						? { exists: false as const, value: undefined }
						: { exists: true as const, value: r.value }),
				}),
			)
			this.overlays.set(id, index)
		}
	}

	/** Host configuration selects its reserved scope and composes saved and bound layers separately. */
	config(owner: PluginNodeAddress): {
		saved: VaultKvHandle
		present: () => Promise<boolean>
		declared: (fallback: readonly ConfigOverlayRecord[]) => readonly ConfigOverlayRecord[]
	} {
		const namespace = CONFIG_NAMESPACE
		const id = ownerNamespace(owner, namespace)
		return {
			saved: this.forScope({ owner, namespace }).kv(),
			present: () =>
				runVaultOperation(this.root, async () => {
					const service = await this.load()
					return service.hasConfigState(id)
				}),
			declared: (fallback: readonly ConfigOverlayRecord[]) => {
				const records = this.configOverlays.get(id)
				if (records !== undefined) return records
				this.configOverlays.set(id, fallback)
				return fallback
			},
		}
	}

	private load(): Promise<VaultService> {
		return (this.loaded ??= (async () => {
			const { VaultService } = await import('./service')
			const config = this.input!
			const store =
				config.backend === 'encrypted'
					? await vaultIo(async () => {
							const fs = this.filesystem()
							const access = { writable: true, durable: config.durable }
							try {
								return {
									fs: await fs.directory(DIRECTORY, { ...access, create: false }),
									ensureDirectory: async () => {
										await fs.directory(DIRECTORY, access)
									},
									ensureReplaceable: async () => {
										try {
											await fs.directory(DIRECTORY, { singleMount: true, create: false })
										} catch (error) {
											if (!fileError(error, 'ENOTSUP')) throw error
											throw new VaultError(
												'invalid_config',
												'Vault maintenance requires a single filesystem mount.',
												{ cause: error },
											)
										}
									},
								}
							} catch (error) {
								if (fileError(error, 'ENOTSUP', 'EROFS'))
									throw new VaultError(
										'invalid_config',
										'Vault filesystem does not satisfy its writable or retention requirements.',
										{ cause: error },
									)
								throw error
							}
						})
					: undefined
			const service = new VaultService(this.root, config, store, this.overlays, () => {
				for (const listener of this.listeners) {
					queueMicrotask(() => {
						if (!this.listeners.has(listener)) return
						try {
							listener()
						} catch {
							this.root.logger.error('Vault unlock listener failed.')
						}
					})
				}
			})
			this.input = undefined
			return service
		})().catch((error: unknown) => {
			this.loaded = undefined
			throw error
		}))
	}

	forOwner(owner: Context): VaultStorage {
		if (owner.root !== this.root)
			throw new TypeError('[core.vault] Context belongs to another root')
		let view = this.views.get(owner)
		if (!view) {
			view = this.storage(owner, (options) => namespaceFrom(owner, options))
			this.views.set(owner, view)
		}
		return view
	}

	/** @internal A trusted Host maintenance operation selects an exact declared node scope. */
	forScope(scope: VaultScope): VaultStorage {
		const selected = snapshotVaultScope(scope)
		const id = ownerNamespace(selected.owner, selected.namespace)
		return this.storage(this.root, (options) => {
			if (options?.namespace !== undefined && options.namespace !== selected.namespace)
				throw new VaultError('invalid_config', 'Vault maintenance scope cannot be changed.')
			return id
		})
	}

	private recordScope(scope: VaultScope): void {
		const normalized = snapshotVaultScope(scope)
		const id = ownerNamespace(normalized.owner, normalized.namespace)
		if (!this.observedScopes.has(id)) this.observedScopes.set(id, normalized)
	}

	/** @internal Summarize active or non-empty Vault scopes without disclosing key names or secret values. */
	summarizeScopes(
		extraOwners: readonly import('../plugins/runtime/identity').PluginNodeAddress[],
		signal?: AbortSignal,
	): Promise<readonly VaultScopeUsage[]> {
		const options = { signal }
		return runVaultOperation(
			this.root,
			async () => {
				const candidates = new Map<string, { scope: VaultScope; active: boolean }>()
				for (const [id, scope] of this.observedScopes) {
					if (scope.namespace?.startsWith('$')) continue
					candidates.set(id, { scope, active: true })
				}
				for (const owner of extraOwners) {
					const normalized = snapshotVaultScope({ owner })
					const id = ownerNamespace(normalized.owner)
					if (!candidates.has(id)) candidates.set(id, { scope: normalized, active: false })
				}
				const service = await this.load()
				const state = await service.describe()
				checkVaultSignal(signal)
				const readable = state.unlocked || state.backend === 'bindings'
				const results: VaultScopeUsage[] = []
				for (const [id, { scope, active }] of candidates) {
					if (!readable) {
						if (!active) continue
						const boundCount = this.overlays.get(id)?.size ?? 0
						results.push(
							Object.freeze({
								owner: scope.owner,
								...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
								kvCount: boundCount > 0 ? boundCount : null,
								blobCount: null,
								active: true,
							}),
						)
						continue
					}
					const { kvCount, blobCount } = await service.countScope(id, signal)
					if (!active && kvCount === 0 && blobCount === 0) continue
					results.push(
						Object.freeze({
							owner: scope.owner,
							...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
							kvCount,
							blobCount,
							active,
						}),
					)
				}
				results.sort((a, b) => {
					const totalA = (a.kvCount ?? 0) + (a.blobCount ?? 0)
					const totalB = (b.kvCount ?? 0) + (b.blobCount ?? 0)
					if (totalB !== totalA) return totalB - totalA
					if (a.active !== b.active) return a.active ? -1 : 1
					return (a.namespace ?? '').localeCompare(b.namespace ?? '')
				})
				return Object.freeze(results)
			},
			options,
		)
	}

	/** @internal Collect present names for one Host inventory scope. */
	inventory(
		scope: VaultMetadataScope,
		signal: AbortSignal,
	): Promise<Readonly<{ kv?: readonly string[]; blobs?: readonly string[] }>> {
		const options = { signal }
		return runVaultOperation(
			this.root,
			() => {
				const selected = snapshotVaultMetadataScope(scope)
				const id = ownerNamespace(selected.owner, selected.namespace)
				return this.use(options, (service) => service.inventory(id, selected, signal))
			},
			options,
		)
	}

	private async use<T>(
		options: VaultOperationOptions | undefined,
		action: (service: VaultService) => Promise<T>,
		writeScope?: string,
	): Promise<T> {
		const service = await this.load()
		await service.prepare(undefined, options?.signal)
		return service.access(() => action(service), options, writeScope)
	}

	private storage(
		owner: Context,
		scope: (options?: VaultNamespaceOptions) => string,
	): VaultStorage {
		const ensureWritable = () => {
			if (this.backend !== 'encrypted')
				throw new VaultError('read_only', 'Vault source is read-only.')
		}
		let defaultKv: VaultKvHandle | undefined
		const kv = (namespaceOptions?: VaultNamespaceOptions): VaultKvHandle => {
			validatePublicNamespace(namespaceOptions?.namespace)
			if (owner.pluginInfo?.nodeAddress) {
				this.recordScope({
					owner: owner.pluginInfo.nodeAddress,
					...(namespaceOptions?.namespace === undefined
						? {}
						: { namespace: namespaceOptions.namespace }),
				})
			}
			if (!namespaceOptions && defaultKv) return defaultKv
			const bound = (id: string, key: string) => {
				this.accessed = true
				validateKey(key)
				return this.overlays.get(id)?.get(key)
			}
			let handle: ReturnType<VaultService['kv']> | undefined
			const selected = scope(namespaceOptions)
			const getRecord = <T>(
				key: string,
				options?: VaultReadOptions,
			): Promise<VaultRecordSnapshot<T>> => {
				const r = bound(selected, key)
				return r
					? Promise.resolve(
							(r.exists && r.value instanceof Uint8Array
								? Object.freeze({ ...r, value: r.value.slice() })
								: r) as VaultRecordSnapshot<T>,
						)
					: this.use(options, (v) => (handle ??= v.kv(owner, selected)).get<T>(key, options))
			}
			const view: VaultKvHandle = Object.freeze<VaultKvHandle>({
				get: (key, options) => runVaultOperation(owner, () => getRecord(key, options), options),
				read: <Schema extends StandardSchemaV1>(
					key: string,
					schema: Schema,
					options?: VaultReadOptions,
				) =>
					runVaultOperation(
						owner,
						async () => {
							if (!isStandardSchemaV1(schema))
								throw new VaultError('invalid_config', 'Vault read requires a Standard Schema.')
							const record = await getRecord(key, options)
							if (!record.exists) return record
							const result = await safeParseStandardSchema(schema, record.value)
							checkVaultSignal(options?.signal)
							if (!result.success)
								throw new VaultError(
									'validation_failed',
									'Vault credential does not satisfy its declared schema.',
								)
							return Object.freeze({
								...record,
								value: result.output as StandardSchemaV1.InferOutput<Schema>,
							})
						},
						options,
					),
				set: (key, value, options) =>
					runVaultOperation(
						owner,
						() => {
							ensureWritable()
							if (bound(selected, key))
								throw new VaultError('read_only', 'Vault source is read-only.')
							const input = cloneJson(value, this.limits.valueBytes)
							const settings = options && { ...options }
							return this.use(
								settings,
								(v) => (handle ??= v.kv(owner, selected)).set(key, input, settings),
								selected,
							)
						},
						options,
					),
				delete: (key, options) =>
					runVaultOperation(
						owner,
						() => {
							ensureWritable()
							if (bound(selected, key))
								throw new VaultError('read_only', 'Vault source is read-only.')
							const settings = options && { ...options }
							return this.use(
								settings,
								(v) => (handle ??= v.kv(owner, selected)).delete(key, settings),
								selected,
							)
						},
						options,
					),
				keys: (options) =>
					runVaultOperation(
						owner,
						() => {
							const settings = snapshotVaultList(options)
							return this.use(settings, (v) => (handle ??= v.kv(owner, selected)).keys(settings))
						},
						options,
					),
				batch: (action, options) =>
					runVaultOperation(
						owner,
						() => {
							ensureWritable()
							if (typeof action !== 'function')
								throw new VaultError('invalid_config', 'Vault batch requires a callback.')
							return this.use(
								options,
								(v) => (handle ??= v.kv(owner, selected)).batch(action, options),
								selected,
							)
						},
						options,
					),
				watch: (key, listener, options) =>
					runVaultOperation(
						owner,
						async () => {
							if (typeof listener !== 'function')
								throw new VaultError('invalid_config', 'Vault watcher requires a listener.')
							const r = bound(selected, key)
							if (r)
								return Object.freeze({
									snapshot: (await getRecord(key, options)) as never,
									dispose() {},
									[Symbol.dispose]() {},
								})
							return this.use(options, (v) =>
								(handle ??= v.kv(owner, selected)).watch(key, listener, options),
							)
						},
						options,
					),
				watchPrefix: (prefix, listener, options) =>
					runVaultOperation(
						owner,
						() => {
							validatePrefix(prefix)
							if (typeof listener !== 'function')
								throw new VaultError('invalid_config', 'Vault watcher requires a listener.')
							return this.use(options, (v) =>
								(handle ??= v.kv(owner, selected)).watchPrefix(prefix, listener, options),
							)
						},
						options,
					),
			})
			if (!namespaceOptions) defaultKv = view
			return view
		}
		const blobs = (namespaceOptions?: VaultNamespaceOptions): VaultBlobsHandle => {
			validatePublicNamespace(namespaceOptions?.namespace)
			if (owner.pluginInfo?.nodeAddress) {
				this.recordScope({
					owner: owner.pluginInfo.nodeAddress,
					...(namespaceOptions?.namespace === undefined
						? {}
						: { namespace: namespaceOptions.namespace }),
				})
			}
			const id = scope(namespaceOptions)
			return Object.freeze<VaultBlobsHandle>({
				list: (options) =>
					runVaultOperation(
						owner,
						() => {
							const settings = snapshotVaultList(options)
							return this.use(settings, (v) => v.blobs(id).list(settings))
						},
						options,
					),
				open: (name) => {
					const invoke = <T>(
						options: VaultOperationOptions | undefined,
						action: (blob: ReturnType<ReturnType<VaultService['blobs']>['open']>) => Promise<T>,
						write = false,
					) =>
						runVaultOperation(
							owner,
							() => {
								validateKey(name)
								if (write) ensureWritable()
								return this.use(
									options,
									(v) => action(v.blobs(id).open(name)),
									write ? id : undefined,
								)
							},
							options,
						)
					return Object.freeze<VaultBlobHandle>({
						exists: (options) => invoke(options, (blob) => blob.exists(options)),
						readBytes: (options) => invoke(options, (blob) => blob.readBytes(options)),
						readText: (options) => invoke(options, (blob) => blob.readText(options)),
						writeBytes: (bytes, options) =>
							runVaultOperation(
								owner,
								async () => {
									ensureWritable()
									validateKey(name)
									if (!(bytes instanceof Uint8Array))
										throw new VaultError('invalid_format', 'Vault blob requires Uint8Array bytes.')
									assertBytes(bytes.byteLength, this.limits.blobBytes, 'blob')
									const copy = Uint8Array.from(bytes)
									try {
										await this.use(
											options,
											(v) => v.blobs(id).open(name).writeBytes(copy, options),
											id,
										)
									} finally {
										copy.fill(0)
									}
								},
								options,
							),
						writeText: (text, options) =>
							runVaultOperation(
								owner,
								async () => {
									ensureWritable()
									validateKey(name)
									if (typeof text !== 'string')
										throw new VaultError('invalid_format', 'Vault blob text must be a string.')
									assertBytes(text.length, this.limits.blobBytes, 'blob')
									const bytes = new TextEncoder().encode(text)
									try {
										assertBytes(bytes.byteLength, this.limits.blobBytes, 'blob')
										await this.use(
											options,
											(v) => v.blobs(id).open(name).writeBytes(bytes, options),
											id,
										)
									} finally {
										bytes.fill(0)
									}
								},
								options,
							),
						delete: (options) => invoke(options, (blob) => blob.delete(options), true),
					})
				},
			})
		}
		return Object.freeze({ kv, blobs })
	}
}
