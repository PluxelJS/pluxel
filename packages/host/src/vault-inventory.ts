import { formatPluginNodeReference, type RootContext } from '@pluxel/core'
import {
	requireConfigService,
	requireVaultHost,
	snapshotVaultMetadataScope,
} from '@pluxel/core/internal'
import type { VaultMetadataScope } from '@pluxel/core/vault'
import type { HostConfigStore } from './config-store'
import type { VaultInventoryRecord } from './deployment-document'
import { DeploymentRevisionConflict } from './document-storage'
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
	observeDeployment: () => Promise<void>,
): HostVaultInventory {
	const vault = requireVaultHost(ctx).admin
	const store = requireConfigService(ctx) as HostConfigStore
	const coordinator = requirePluginHostCoordinator(ctx)
	let pending: Promise<void> | undefined
	let status: HostVaultInventoryStatus = { state: 'idle' }
	let closed = false
	async function collectAndPublish(): Promise<void> {
		const observedAt = new Date().toISOString()
		const entries: VaultInventoryRecord[] = []
		for (const scope of scopes) {
			const owner = formatPluginNodeReference(scope.owner)
			try {
				const { kv, blobs } = await vault.metadata(scope)
				entries.push({
					owner,
					...(scope.namespace === undefined ? {} : { namespace: scope.namespace }),
					observedAt,
					...(kv
						? {
								kv: kv
									.filter((record) => record.exists)
									.map((record) => record.key)
									.sort(),
							}
						: {}),
					...(blobs ? { blobs: [...blobs].sort() } : {}),
				})
			} catch (cause) {
				throw new Error(
					`Cannot enumerate Vault names for ${owner} (${scope.namespace ?? 'default'})`,
					{ cause },
				)
			}
		}
		const publish = () =>
			coordinator.runExclusive('vault-inventory', async () => {
				if (closed) throw new Error('Vault inventory is closed')
				try {
					await store.writeVaultInventory(entries)
				} catch (error) {
					if (!(error instanceof RangeError)) throw error
					const ranges = entries
						.slice(0, 3)
						.map((row) => `${row.owner} (${row.namespace ?? 'default'})`)
					throw new RangeError(
						`Vault inventory for ${entries.length} scope(s) [${ranges.join(', ')}]: ${error.message}`,
						{ cause: error },
					)
				}
			})
		try {
			await publish()
		} catch (error) {
			if (!(error instanceof DeploymentRevisionConflict) || closed) throw error
			// An editor may have changed configuration or the graph since the last observation.
			await observeDeployment()
			await publish()
		}
		status = { state: 'published' }
	}

	const refresh = (): Promise<void> => {
		if (closed) return Promise.reject(new Error('Vault inventory is closed'))
		if (pending) return pending
		status = { state: 'refreshing' }
		pending = collectAndPublish()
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
