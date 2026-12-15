import type { HostDocumentStorage, HostPersistenceRetention } from '../storage/documents'
import type { FsService } from '../fs/service'
import { requireCoreFilesystem, requireCoreRuntime } from '../context/core-context'
import type { RootContext } from '../context/Context'
import type { StateHostService } from '../state/types'
import type { VaultRuntime } from '../vault/runtime'

/** @internal Borrow this root's fixed runtime data filesystem. */
export function requireFs(root: RootContext): FsService {
	return requireCoreFilesystem(root)
}

function hostDocumentDirectory(namespace: string): string {
	if (!/^[a-z][a-z0-9-]*$/.test(namespace))
		throw new TypeError('[core.fs] Host document namespace must be a lowercase identifier')
	return `services/host/${namespace}`
}

/** @internal Borrow ordinary Host documents from their domain-owned namespace. */
export function requireHostDocuments(root: RootContext, namespace: string): HostDocumentStorage {
	return requireCoreRuntime(root).storage.documents.open(hostDocumentDirectory(namespace))
}

/** @internal Retention is established by the root's document adapter. */
export function requireHostDocumentRetention(
	root: RootContext,
	namespace: string,
): HostPersistenceRetention {
	return requireCoreRuntime(root).storage.documents.retention(hostDocumentDirectory(namespace))
}

/** @internal Plugin Store status, explicit writer recovery and event-end draining. */
export function requireStateHost(root: RootContext): StateHostService {
	return requireCoreRuntime(root).state
}

/** @internal Root-owned credential administration and deployment injection. */
export function requireVaultHost(root: RootContext): VaultRuntime {
	return requireCoreRuntime(root).vault
}
