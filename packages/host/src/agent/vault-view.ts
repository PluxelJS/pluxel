import type { Effects } from '@pluxel/core'
import type { VaultBlobsHandle, VaultKvHandle, VaultStorageApi } from '@pluxel/core/vault'

/** Vault returns capabilities whose lifetime also belongs to the borrowing script run. */
export function createBorrowedVaultView(
	vault: VaultStorageApi,
	scope: Readonly<{
		borrow<T>(value: T): T
		defer(cleanup: () => void): ReturnType<Effects['defer']>
	}>,
): VaultStorageApi {
	const { borrow, defer } = scope
	const subscription = <T extends { dispose(): void }>(value: T): T => {
		let registration: ReturnType<typeof defer>
		try {
			registration = defer(() => value.dispose())
		} catch (error) {
			value.dispose()
			throw error
		}
		return borrow(
			Object.freeze({
				...value,
				dispose(): void {
					void registration.dispose()
				},
			}),
		)
	}
	const kv = (handle: VaultKvHandle): VaultKvHandle =>
		borrow(
			Object.freeze({
				...handle,
				batch: (run, options) => handle.batch((tx) => borrow(() => run(borrow(tx)))(), options),
				watch: async (key, listener, options) =>
					subscription(await handle.watch(key, borrow(listener), options)),
				watchPrefix: async (prefix, listener, options) =>
					subscription(await handle.watchPrefix(prefix, borrow(listener), options)),
			} satisfies VaultKvHandle),
		)
	const blobs = (handle: VaultBlobsHandle): VaultBlobsHandle =>
		borrow(
			Object.freeze({
				list: (options) => handle.list(options),
				open: (name) => borrow(handle.open(name)),
			} satisfies VaultBlobsHandle),
		)
	return borrow(
		Object.freeze({
			kv: (input) => kv(vault.kv(input)),
			blobs: (input) => blobs(vault.blobs(input)),
		} satisfies VaultStorageApi),
	)
}
