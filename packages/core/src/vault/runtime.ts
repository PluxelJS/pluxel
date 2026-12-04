import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Context, RootContext } from '../context/Context'
import type { FsService } from '../fs/service'
import { isStandardSchemaV1, safeParseStandardSchema } from '../services/config/standardSchema'
import {
	snapshotVaultBindings,
	snapshotVaultList,
	snapshotVaultMetadataScope,
	snapshotVaultScope,
	validatePrefix,
} from './bindings'
import { VaultError, vaultIo } from './error'
import { assertBytes, fileError } from './files'
import { checkVaultSignal, runVaultOperation } from './operation'
import { VAULT_IDENTITY_ENV, vaultLimits } from './options'
import { namespaceFrom, ownerNamespace, validateKey } from './paths'
import type { VaultService } from './service'
import type {
	VaultAdminApi,
	VaultBindingRecord,
	VaultBlobHandle,
	VaultBlobsHandle,
	VaultKvHandle,
	VaultMetadataScope,
	VaultNamespaceOptions,
	VaultOperationOptions,
	VaultReadOptions,
	VaultRecordSnapshot,
	VaultScope,
	VaultServiceConfig,
	VaultStorageApi,
} from './types'
import { cloneJson } from './value'

const DIRECTORY = 'services/vault'

/** Owns lazy storage initialization and admits each complete operation through the owner gate. */
export class VaultRuntime {
	private loaded?: Promise<VaultService>
	private input?: Readonly<VaultServiceConfig>
	private accessed = false
	private bindings: readonly VaultBindingRecord[] = []
	private readonly overlays = new Map<string, Map<string, VaultRecordSnapshot>>()
	private readonly views = new WeakMap<Context, VaultStorageApi>()
	private readonly listeners = new Set<() => void>()
	private readonly backend: VaultServiceConfig['backend']
	private readonly limits: ReturnType<typeof vaultLimits>
	readonly admin: VaultAdminApi

	constructor(
		private readonly root: RootContext,
		config: Readonly<VaultServiceConfig>,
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
				this.input = undefined
			},
			{ tag: 'Vault', phase: 'shutdown' },
		)
		const identityEnv = config.deployIdentityEnv ?? VAULT_IDENTITY_ENV
		const run = <T>(
			options: VaultOperationOptions | undefined,
			use: (vault: VaultService) => Promise<T>,
		) => runVaultOperation(root, async () => use(await this.load()), options)
		this.admin = Object.freeze<VaultAdminApi>({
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
						const [{ generateDeployKey }, { auditVault }] = await Promise.all([
							import('./age'),
							import('./service'),
						])
						try {
							const key = await generateDeployKey(identityEnv)
							checkVaultSignal(options?.signal)
							auditVault(root, 'generateDeployKey', true, 'Vault deployment key generated.')
							return key
						} catch (error) {
							auditVault(
								root,
								'generateDeployKey',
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
					throw new VaultError('INVALID_CONFIG', 'Vault unlock requires a listener.')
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
								throw new VaultError('INVALID_CONFIG', 'Invalid Vault provisioning operation.')
							const { owner, namespace, key } = change
							const storage = this.forScope({ owner, namespace })
							if (change.kind === 'kv') {
								const kv = storage.kv()
								if (change.action === 'set') await kv.set(key, change.value, options)
								else await kv.delete(key, options)
							} else {
								const blob = storage.blobs().open(key)
								if (change.action === 'set') await blob.writeBytes(change.bytes, options)
								else await blob.remove(options)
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
								'INVALID_CONFIG',
								'Vault export requires scopes and deployment recipients.',
							)
						const selected = scopes.map(snapshotVaultScope)
						const distinct = new Set(
							selected.map(({ owner, namespace }) => ownerNamespace(owner, namespace)),
						)
						if (distinct.size !== selected.length)
							throw new VaultError('INVALID_CONFIG', 'Vault export scopes must be unique.')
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
												'INVALID_CONFIG',
												'Vault maintenance requires a single filesystem mount.',
												{ cause: error },
											)
										}
									},
								}
							} catch (error) {
								if (fileError(error, 'ENOTSUP', 'EROFS'))
									throw new VaultError(
										'INVALID_CONFIG',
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

	forOwner(owner: Context): VaultStorageApi {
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
	forScope(scope: VaultScope): VaultStorageApi {
		const selected = snapshotVaultScope(scope)
		const id = ownerNamespace(selected.owner, selected.namespace)
		return this.storage(this.root, (options) => {
			if (options?.namespace !== undefined && options.namespace !== selected.namespace)
				throw new VaultError('INVALID_CONFIG', 'Vault maintenance scope cannot be changed.')
			return id
		})
	}

	/** @internal Collect present names for one Host inventory scope. */
	inventory(scope: VaultMetadataScope, signal: AbortSignal) {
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
	): VaultStorageApi {
		const ensureWritable = () => {
			if (this.backend !== 'encrypted')
				throw new VaultError('READ_ONLY', 'Vault source is read-only.')
		}
		let defaultKv: VaultKvHandle | undefined
		const kv = (namespaceOptions?: VaultNamespaceOptions): VaultKvHandle => {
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
					? Promise.resolve(r as VaultRecordSnapshot<T>)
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
								throw new VaultError('INVALID_CONFIG', 'Vault read requires a Standard Schema.')
							const record = await getRecord(key, options)
							if (!record.exists) return record
							const result = await safeParseStandardSchema(schema, record.value)
							checkVaultSignal(options?.signal)
							if (!result.success)
								throw new VaultError(
									'VALIDATION_FAILED',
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
								throw new VaultError('READ_ONLY', 'Vault source is read-only.')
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
								throw new VaultError('READ_ONLY', 'Vault source is read-only.')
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
								throw new VaultError('INVALID_CONFIG', 'Vault batch requires a callback.')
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
								throw new VaultError('INVALID_CONFIG', 'Vault watcher requires a listener.')
							const r = bound(selected, key)
							if (r) return Object.freeze({ snapshot: r as never, dispose() {} })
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
								throw new VaultError('INVALID_CONFIG', 'Vault watcher requires a listener.')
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
										throw new VaultError('INVALID_FORMAT', 'Vault blob requires Uint8Array bytes.')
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
										throw new VaultError('INVALID_FORMAT', 'Vault blob text must be a string.')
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
						remove: (options) => invoke(options, (blob) => blob.remove(options), true),
					})
				},
			})
		}
		return Object.freeze({ kv, blobs })
	}
}
