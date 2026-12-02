import { formatPluginNodeReference, type RootContext } from '@pluxel/core'
import {
	enterOwnerInvocation,
	MAX_DOCUMENT_BYTES,
	requireVaultHost,
	snapshotVaultMetadataScope,
} from '@pluxel/core/internal'
import type { VaultMetadataScope } from '@pluxel/core/vault'
import type { ResolvedHostStoreStorageOptions } from './document-storage'

export const VAULT_INVENTORY_FILENAME = 'vault-inventory.json'

type InventoryEntry = {
	owner: string
	namespace?: string
	kv?: readonly string[]
	blobs?: readonly string[]
}

export type HostVaultInventoryStatus =
	| { readonly state: 'idle' | 'refreshing' | 'published' }
	| { readonly state: 'failed'; readonly message: string }

export interface HostVaultInventory {
	/** Publish a fresh observation of the application's authorized Vault names. */
	refresh(): Promise<void>
	status(): HostVaultInventoryStatus
}

export function snapshotVaultInventory(input: readonly VaultMetadataScope[] | undefined) {
	if (input === undefined) return undefined
	if (!Array.isArray(input)) throw new TypeError('vaultInventory must be an array of scopes')
	const identities = new Set<string>()
	const scopes = input.map(snapshotVaultMetadataScope)
	for (const { owner, namespace } of scopes) {
		const key = JSON.stringify([formatPluginNodeReference(owner), namespace])
		if (identities.has(key)) throw new TypeError('Duplicate vaultInventory scope')
		identities.add(key)
	}
	return Object.freeze(scopes)
}

export function installVaultInventory(
	ctx: RootContext,
	scopes: readonly VaultMetadataScope[],
	documents: ResolvedHostStoreStorageOptions,
): HostVaultInventory {
	const vault = requireVaultHost(ctx).admin
	let pending: Promise<void> | undefined
	let trailing: Promise<void> | undefined
	let status: HostVaultInventoryStatus = { state: 'idle' }
	let closed = false

	async function collectNames(
		scope: VaultMetadataScope,
		category: 'kv' | 'blobs',
		signal: AbortSignal,
	) {
		const limit = 1000
		const names: string[] = []
		let after: string | undefined
		while (true) {
			const { kv, blobs } = await vault.metadata(
				{ owner: scope.owner, namespace: scope.namespace, [category]: true },
				{ limit, after, signal },
			)
			const page = kv ?? blobs ?? []
			for (const record of page) {
				if (typeof record === 'string') names.push(record)
				else if (record.exists) names.push(record.key)
			}
			if (page.length < limit) return names
			const last = page[page.length - 1]!
			after = typeof last === 'string' ? last : last.key
		}
	}

	async function collectAndPublish(signal: AbortSignal) {
		const { storage, readOnly } = documents
		if (!storage || readOnly) throw new Error('Vault inventory requires writable document storage')
		const observedAt = new Date().toISOString()
		const entries: InventoryEntry[] = []
		for (const scope of scopes) {
			const owner = formatPluginNodeReference(scope.owner)
			try {
				entries.push({
					owner,
					...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
					...(scope.kv ? { kv: await collectNames(scope, 'kv', signal) } : {}),
					...(scope.blobs ? { blobs: await collectNames(scope, 'blobs', signal) } : {}),
				})
			} catch (cause) {
				throw new Error(
					`Cannot enumerate Vault names for ${owner} (${scope.namespace ?? 'default'})`,
					{ cause },
				)
			}
		}
		const serialize = (timestamp: string) =>
			JSON.stringify({ version: 1, observedAt: timestamp, entries }, null, 2) + '\n'
		const text = serialize(observedAt)
		if (
			text.length > MAX_DOCUMENT_BYTES ||
			(text.length * 3 > MAX_DOCUMENT_BYTES &&
				new TextEncoder().encode(text).byteLength > MAX_DOCUMENT_BYTES)
		) {
			throw new RangeError(`Vault inventory exceeds ${MAX_DOCUMENT_BYTES} UTF-8 bytes`)
		}
		const previous = await storage.getText(VAULT_INVENTORY_FILENAME)
		if (previous !== undefined) {
			let timestamp: unknown
			try {
				timestamp = JSON.parse(previous)?.observedAt
			} catch {
				// The next observation can replace a damaged generated artifact.
			}
			if (
				typeof timestamp === 'string' &&
				Number.isFinite(Date.parse(timestamp)) &&
				new Date(timestamp).toISOString() === timestamp &&
				previous === serialize(timestamp)
			)
				return
		}
		signal.throwIfAborted()
		await storage.put(VAULT_INVENTORY_FILENAME, text)
	}

	async function publish() {
		status = { state: 'refreshing' }
		try {
			const lease = enterOwnerInvocation(ctx)
			try {
				await collectAndPublish(lease.signal)
			} finally {
				lease.dispose()
			}
			status = { state: 'published' }
		} catch (error) {
			status = {
				state: 'failed',
				message: error instanceof Error ? error.message : String(error),
			}
			throw error
		}
	}

	function start() {
		pending = publish().finally(() => {
			pending = undefined
		})
		return pending
	}

	function startTrailing() {
		trailing = undefined
		if (closed) throw new Error('Vault inventory is closed')
		return start()
	}

	function refresh(): Promise<void> {
		if (closed) return Promise.reject(new Error('Vault inventory is closed'))
		if (trailing) return trailing
		if (!pending) return start()
		trailing = pending.then(startTrailing, startTrailing)
		return trailing
	}

	const unsubscribe = vault.onUnlock(() => {
		if (!pending && !trailing) void refresh().catch(() => {})
	})
	ctx.effects.defer(async () => {
		closed = true
		unsubscribe()
		await (trailing ?? pending)?.catch(() => {})
	})
	return Object.freeze({ refresh, status: () => ({ ...status }) })
}
