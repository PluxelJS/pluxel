import { formatPluginNodeReference, parsePluginNodeAddress, type RootContext } from '@pluxel/core'
import { requireConfigService, requireVaultHost } from '@pluxel/core/internal'
import type { VaultMetadataScope } from '@pluxel/core/vault'
import { assertDataObject } from './config-records'
import type { HostConfigStore } from './config-store'
import { requirePluginHostCoordinator } from './install'

export type HostVaultInventoryStatus =
	| { readonly state: 'idle' | 'refreshing' | 'published' }
	| { readonly state: 'failed'; readonly message: string }

export interface HostVaultInventory {
	/** Gather fresh names in the application's authorized scopes and await the YAML commit. */
	refresh(): Promise<void>
	status(): HostVaultInventoryStatus
}

export function snapshotVaultInventory(input: readonly VaultMetadataScope[] | undefined) {
	if (input === undefined) return undefined
	if (!Array.isArray(input)) throw new TypeError('vaultInventory must be an array of scopes')
	const identities = new Set<string>()
	const scopes = input.map((scope) => {
		assertDataObject(scope, 'vaultInventory scope', ['owner', 'namespace', 'kv', 'blobs'])
		const owner = parsePluginNodeAddress(scope.owner)
		const namespace = scope.namespace
		if (namespace !== undefined && (typeof namespace !== 'string' || namespace.length === 0))
			throw new TypeError('vaultInventory namespace must be a non-empty string')
		for (const field of ['kv', 'blobs'] as const) {
			if (scope[field] !== undefined && typeof scope[field] !== 'boolean')
				throw new TypeError('vaultInventory category must be a boolean')
		}
		if (scope.kv !== true && scope.blobs !== true)
			throw new TypeError('Select kv or blobs in each vaultInventory scope')
		const key = JSON.stringify([formatPluginNodeReference(owner), namespace])
		if (identities.has(key)) throw new TypeError('Duplicate vaultInventory scope')
		identities.add(key)
		return Object.freeze({
			owner,
			...(typeof namespace === 'string' ? { namespace } : {}),
			kv: scope.kv === true,
			blobs: scope.blobs === true,
		})
	})
	return Object.freeze(scopes)
}

export function installVaultInventory(
	ctx: RootContext,
	scopes: readonly VaultMetadataScope[],
): HostVaultInventory {
	const vault = requireVaultHost(ctx).admin
	const store = requireConfigService(ctx) as HostConfigStore
	const coordinator = requirePluginHostCoordinator(ctx)
	let pending: Promise<void> | undefined
	let status: HostVaultInventoryStatus = { state: 'idle' }
	let closed = false
	const refresh = (): Promise<void> => {
		if (closed) return Promise.reject(new Error('Vault inventory is closed'))
		if (pending) return pending
		status = { state: 'refreshing' }
		pending = Promise.resolve()
			.then(async (): Promise<void> => {
				const observedAt = new Date().toISOString()
				const entries: {
					owner: string
					namespace?: string
					observedAt: string
					kv?: string[]
					blobs?: string[]
				}[] = []
				for (const scope of scopes) {
					const owner = formatPluginNodeReference(scope.owner)
					try {
						const metadata = await vault.metadata(scope)
						entries.push({
							owner,
							...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
							observedAt,
							...(metadata.kv
								? {
										kv: metadata.kv
											.filter((record) => record.exists)
											.map((record) => record.key)
											.sort(),
									}
								: {}),
							...(metadata.blobs ? { blobs: [...metadata.blobs].sort() } : {}),
						})
					} catch (cause) {
						throw new Error(
							`Cannot enumerate Vault names for ${owner} (${scope.namespace ?? 'default'})`,
							{ cause },
						)
					}
				}
				if (closed) throw new Error('Vault inventory is closed')
				await coordinator.runExclusive('vault-inventory', () => store.writeVaultInventory(entries))
				status = { state: 'published' }
				return undefined
			})
			.catch((error: unknown) => {
				status = {
					state: 'failed',
					message: error instanceof Error ? error.message : String(error),
				}
				throw error
			})
			.finally(() => {
				pending = undefined
			})
		return pending
	}
	const unsubscribe = vault.onUnlock(() => {
		void refresh().catch(() => {})
	})
	ctx.effects.defer(async () => {
		closed = true
		unsubscribe()
		await pending?.catch(() => {})
	})
	return Object.freeze({ refresh, status: () => ({ ...status }) })
}
