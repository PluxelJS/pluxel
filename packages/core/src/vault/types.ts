import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { PluginNodeTarget } from '../internal/plugin-target'
import type { PluginNodeAddress } from '../plugins/runtime/identity'

type VaultDeployIdentityOptions = {
	deployIdentity?: string
	/** Name shown in administrative state. The application still supplies the identity explicitly. */
	deployIdentityEnv?: string
}

export type VaultStorageLimits = Readonly<{
	valueBytes?: number
	namespaceBytes?: number
	blobBytes?: number
}>

export type VaultConfig =
	| {
			backend?: 'bindings'
			deployIdentity?: never
			deployIdentityEnv?: never
			durable?: false
	  }
	| (VaultDeployIdentityOptions & { backend: 'sealed'; ciphertext: Uint8Array; durable?: false })
	| (VaultDeployIdentityOptions & {
			backend: 'encrypted'
			durable?: boolean
			seed?: Uint8Array
			/** Use external age recipients only and never create a local private key. */
			hostIdentity?: false
			limits?: VaultStorageLimits
	  })

export type VaultScope = Readonly<{
	owner: PluginNodeAddress
	namespace?: string
}>

export type VaultScopeInput = Readonly<{
	owner: PluginNodeTarget
	namespace?: string
}>

/** Exactly the namespace and categories the administrator elects to disclose. */
export type VaultMetadataScope = VaultScope &
	Readonly<{
		kv?: boolean
		blobs?: boolean
	}>

export type VaultMetadataScopeInput = VaultScopeInput &
	Readonly<{
		kv?: boolean
		blobs?: boolean
	}>
export type VaultMetadata = Readonly<{
	/** To continue, set after to the last key in this page and request only KV. */
	kv?: readonly Omit<VaultRecordSnapshot, 'value'>[]
	/** To continue, set after to the last name in this page and request only blobs. */
	blobs?: readonly string[]
}>

/** Read-only usage count for one Vault scope without disclosing key names or secret values. */
export type VaultScopeUsage = VaultScope &
	Readonly<{
		/** Number of KV keys in this scope, or `null` when the Vault is locked. */
		kvCount: number | null
		/** Number of blobs in this scope, or `null` when the Vault is locked. */
		blobCount: number | null
		/** Whether this scope was accessed via `ctx.vault`, bindings, or provisioning in this process. */
		active: boolean
	}>

type VaultReleaseEntry = VaultScope & Readonly<{ key: string }>
type VaultReleaseInputEntry = VaultScopeInput & Readonly<{ key: string }>
export type VaultReleaseRecord = VaultReleaseInputEntry &
	Readonly<
		| { kind: 'kv'; revision: number; value: unknown }
		| { kind: 'kv-delete'; revision: number }
		| { kind: 'blob'; bytes: Uint8Array }
	>
export type VaultReleaseMetadata = VaultReleaseEntry &
	Readonly<{ kind: 'kv' | 'kv-delete'; revision: number } | { kind: 'blob' }>

export type VaultProvisionChange = VaultReleaseInputEntry &
	Readonly<
		| { kind: 'kv'; action: 'set'; value: unknown }
		| { kind: 'blob'; action: 'set'; bytes: Uint8Array }
		| { kind: 'kv' | 'blob'; action: 'delete' }
	>

export type VaultNamespaceOptions = Readonly<{ namespace?: string }>

export type VaultStatusError = {
	code: string
	message: string
}

export type VaultUnlockSource = 'host' | 'deploy'
export type VaultAccessReason = 'unlock_required'

export type VaultAdminState = {
	backend: 'bindings' | 'sealed' | 'encrypted'
	/** Whether this backend supports mutations when unlocked. */
	writable: boolean
	present: boolean
	unlocked: boolean
	reason?: VaultAccessReason
	unlockedBy: VaultUnlockSource | null
	lastError?: VaultStatusError
	deploy: {
		env: string
		identityPresent: boolean
		recipients: readonly string[]
	}
	hostIdentityPresent: boolean
}

export type VaultKeyPair = {
	publicKey: string
	privateKey: string
	envName: string
}

export type VaultRecordSnapshot<T = unknown> = Readonly<
	{
		key: string
		/** Stored record revision; external replacement or explicit compaction can decrease it. */
		revision: number
		source: 'kv' | 'env' | 'file' | 'code'
		writable: boolean
	} & ({ exists: true; value: T } | { exists: false; value: undefined })
>

/** Abort before commit. Once a persistent write starts its actual outcome is returned. */
export type VaultOperationOptions = Readonly<{ signal?: AbortSignal }>
export type VaultReadOptions = VaultOperationOptions & Readonly<{ verify?: boolean }>
/** Checks this instance's loaded snapshot only; it does not coordinate writers in other Hosts. */
export type VaultWriteOptions = VaultOperationOptions & Readonly<{ expectedRevision?: number }>
export type VaultListOptions = VaultOperationOptions &
	Readonly<{ prefix?: string; after?: string; limit?: number }>
export type VaultUnlockOptions = VaultOperationOptions & Readonly<{ identity?: string }>

export type VaultSubscription<T = unknown> = Readonly<{
	snapshot: VaultRecordSnapshot<T>
	dispose(): void
	[Symbol.dispose](): void
}>
export type VaultPrefixSubscription<T = unknown> = Readonly<{
	/** Atomic initial prefix snapshot. Prefixes larger than 1000 records are rejected. */
	snapshots: readonly VaultRecordSnapshot<T>[]
	dispose(): void
	[Symbol.dispose](): void
}>
export type VaultKvTransaction = {
	/** Unvalidated caller-asserted read; prefer `read(key, schema)` when validating stored credentials. */
	get<T = unknown>(key: string): VaultRecordSnapshot<T>
	/** Read and validate a stored record inside the transaction with a Standard Schema. */
	read<Schema extends StandardSchemaV1>(
		key: string,
		schema: Schema,
	): Promise<VaultRecordSnapshot<StandardSchemaV1.InferOutput<Schema>>>
	set(key: string, value: unknown, options?: VaultWriteOptions): VaultRecordSnapshot
	delete(key: string, options?: VaultWriteOptions): VaultRecordSnapshot
	keys(options?: VaultListOptions): readonly string[]
}
export type VaultKvHandle = {
	/**
	 * Read a stored credential as caller-asserted type `T` without runtime schema validation.
	 * Trust boundary: `<T>` is a TypeScript assertion only; prefer `read(key, schema)` for validated reads.
	 */
	get<T = unknown>(key: string, options?: VaultReadOptions): Promise<VaultRecordSnapshot<T>>
	read<Schema extends StandardSchemaV1>(
		key: string,
		schema: Schema,
		options?: VaultReadOptions,
	): Promise<VaultRecordSnapshot<StandardSchemaV1.InferOutput<Schema>>>
	set(key: string, value: unknown, options?: VaultWriteOptions): Promise<VaultRecordSnapshot>
	delete(key: string, options?: VaultWriteOptions): Promise<VaultRecordSnapshot>
	keys(options?: VaultListOptions): Promise<readonly string[]>
	batch<T>(
		run: (tx: VaultKvTransaction) => T | Promise<T>,
		options?: VaultOperationOptions,
	): Promise<T>
	watchPrefix<T = unknown>(
		prefix: string,
		listener: (snapshot: VaultRecordSnapshot<T>) => void | Promise<void>,
		options?: VaultOperationOptions,
	): Promise<VaultPrefixSubscription<T>>
	watch<T = unknown>(
		key: string,
		listener: (snapshot: VaultRecordSnapshot<T>) => void | Promise<void>,
		options?: VaultOperationOptions,
	): Promise<VaultSubscription<T>>
}

export type VaultBlobHandle = {
	exists(options?: VaultOperationOptions): Promise<boolean>
	readBytes(options?: VaultOperationOptions): Promise<Uint8Array | undefined>
	readText(options?: VaultOperationOptions): Promise<string | undefined>
	writeBytes(bytes: Uint8Array, options?: VaultOperationOptions): Promise<void>
	writeText(text: string, options?: VaultOperationOptions): Promise<void>
	delete(options?: VaultOperationOptions): Promise<void>
}

export type VaultBlobsHandle = {
	open(name: string): VaultBlobHandle
	list(options?: VaultListOptions): Promise<readonly string[]>
}

export type VaultStorage = {
	kv(options?: VaultNamespaceOptions): VaultKvHandle
	blobs(options?: VaultNamespaceOptions): VaultBlobsHandle
}

export type VaultAdmin = {
	metadata(scope: VaultMetadataScopeInput, options?: VaultListOptions): Promise<VaultMetadata>
	onUnlock(listener: () => void): () => void
	preflight(options?: VaultOperationOptions): Promise<VaultAdminState>
	describe(options?: VaultOperationOptions): Promise<VaultAdminState>
	unlock(options?: VaultUnlockOptions): Promise<VaultAdminState>
	rekey(options?: VaultOperationOptions): Promise<void>
	ensureHostKey(options?: VaultOperationOptions): Promise<string>
	setDeployRecipients(
		recipients: readonly string[],
		options?: VaultOperationOptions,
	): Promise<VaultAdminState>
	generateDeployKey(options?: VaultOperationOptions): Promise<VaultKeyPair>
	rotateDataKey(options?: VaultOperationOptions): Promise<VaultAdminState>
	rotateHostKey(options?: VaultOperationOptions): Promise<VaultAdminState>
	provision(change: VaultProvisionChange, options?: VaultOperationOptions): Promise<void>
	exportSealed(
		scopes: readonly VaultScopeInput[],
		recipients: readonly string[],
		options?: VaultOperationOptions,
	): Promise<Uint8Array>
	verify(options?: VaultOperationOptions): Promise<{ namespaces: number; blobs: number }>
	compact(options?: VaultOperationOptions): Promise<{ removedTombstones: number }>
}
