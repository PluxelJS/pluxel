import type { PluginNodeAddress } from '../plugins/runtime/identity'

export type VaultServiceConfig =
	| { backend?: 'bindings'; deployIdentity?: never; durable?: false }
	| { backend: 'sealed'; ciphertext: Uint8Array; deployIdentity?: string; durable?: false }
	| { backend: 'encrypted'; durable?: boolean; deployIdentity?: string; seed?: Uint8Array }

/** Exactly the namespace and categories the administrator elects to disclose. */
export type VaultMetadataScope = Readonly<{
	owner: PluginNodeAddress
	namespace?: string
	kv?: boolean
	blobs?: boolean
}>
export type VaultMetadata = Readonly<{
	kv?: readonly Omit<VaultRecordSnapshot, 'value'>[]
	blobs?: readonly string[]
}>

/** Input to offline age sealing. An omitted KV value carries a deletion revision. */
export type VaultReleaseRecord = Readonly<
	{
		owner: PluginNodeAddress
		namespace?: string
		key: string
	} & ({ kind: 'kv'; revision: number; value?: unknown } | { kind: 'blob'; bytes: Uint8Array })
>

export type VaultNamespaceOptions = {
	namespace?: string
}

export type VaultStatusError = {
	code: string
	message: string
}

export type VaultUnlockSource = 'host' | 'deploy'

export type VaultAccessReason = 'unlock_required'
export type VaultNamespaceStats = {
	namespace: string
	kvKeys: number
	blobs: number
}

export type VaultAdminState = {
	present: boolean
	unlocked: boolean
	reason?: VaultAccessReason
	unlockedBy: VaultUnlockSource | null
	lastError?: VaultStatusError
	deploy: {
		env: string
		identityPresent: boolean
		recipients: string[]
	}
	hostIdentityPresent: boolean
	namespaces?: VaultNamespaceStats[]
}

export type VaultKeyPair = {
	publicKey: string
	privateKey: string
	envName: string
}

export type VaultRecordSnapshot<T = unknown> = Readonly<{
	key: string
	exists: boolean
	value: T | undefined
	/** Stored record revision; external file replacement can repeat or decrease it. */
	revision: number
	source: 'kv' | 'env' | 'file'
	writable: boolean
}>
/** Checks this instance's loaded snapshot only; it does not coordinate writers in other Hosts. */
export type VaultWriteOptions = Readonly<{ expectedRevision?: number }>
export type VaultListOptions = Readonly<{ prefix?: string; after?: string; limit?: number }>
export type VaultSubscription<T = unknown> = Readonly<{
	snapshot: VaultRecordSnapshot<T>
	dispose(): void
}>
export type VaultPrefixSubscription<T = unknown> = Readonly<{
	/** Atomic initial prefix snapshot. Prefixes larger than 1000 records are rejected. */
	snapshots: readonly VaultRecordSnapshot<T>[]
	dispose(): void
}>
export type VaultKvTransaction = {
	get<T = unknown>(key: string): VaultRecordSnapshot<T>
	set(key: string, value: unknown, options?: VaultWriteOptions): VaultRecordSnapshot
	delete(key: string, options?: VaultWriteOptions): VaultRecordSnapshot
	keys(options?: VaultListOptions): readonly string[]
}
export type VaultKvHandle = {
	get<T = unknown>(key: string): Promise<VaultRecordSnapshot<T>>
	set(key: string, value: unknown, options?: VaultWriteOptions): Promise<VaultRecordSnapshot>
	delete(key: string, options?: VaultWriteOptions): Promise<VaultRecordSnapshot>
	keys(options?: VaultListOptions): Promise<readonly string[]>
	batch<T>(run: (tx: VaultKvTransaction) => T | Promise<T>): Promise<T>
	watchPrefix<T = unknown>(
		prefix: string,
		listener: (snapshot: VaultRecordSnapshot<T>) => void | Promise<void>,
	): Promise<VaultPrefixSubscription<T>>
	watch<T = unknown>(
		key: string,
		listener: (snapshot: VaultRecordSnapshot<T>) => void | Promise<void>,
	): Promise<VaultSubscription<T>>
}

export type VaultBlobHandle = {
	exists: () => Promise<boolean>
	readBytes: () => Promise<Uint8Array | undefined>
	readText: () => Promise<string | undefined>
	writeBytes: (bytes: Uint8Array) => Promise<void>
	writeText: (text: string) => Promise<void>
	remove: () => Promise<void>
	describe: () => { path: string }
}

export type VaultBlobsHandle = {
	open: (name: string) => VaultBlobHandle
	list: () => Promise<string[]>
}

export type VaultNamespace = {
	name: string
	kv: () => VaultKvHandle
	blobs: () => VaultBlobsHandle
}

export type VaultStorageApi = {
	kv: (options?: VaultNamespaceOptions) => VaultKvHandle
	blobs: (options?: VaultNamespaceOptions) => VaultBlobsHandle
	namespace: (name?: string) => VaultNamespace
	flush: () => Promise<void>
}

export type VaultAdminApi = {
	metadata(scope: VaultMetadataScope): Promise<VaultMetadata>
	onUnlock(listener: () => void): () => void
	preflight: () => Promise<VaultAdminState>
	describe: () => Promise<VaultAdminState>
	unlock: () => Promise<VaultAdminState>
	rekey: () => Promise<void>
	ensureHostKey: () => Promise<string>
	setDeployRecipients: (recipients: string[]) => Promise<VaultAdminState>
	generateDeployKey: () => Promise<VaultKeyPair>
}

/** Validated deployment records injected by Host before Plugin admission. */
export type VaultBindingRecord = Readonly<{
	owner: PluginNodeAddress
	namespace?: string
	key: string
	value: unknown
	source: 'env' | 'file'
}>
