import type { SecurityEvent } from '@pluxel/core/internal'
import type { AdminAccessOverview } from '../services/admin-access/types'
import type {
	VaultAdminState,
	VaultKeyPair,
	VaultMetadata,
	VaultMetadataScope,
} from '@pluxel/core/vault'

export type { AdminAccessOverview } from '../services/admin-access/types'
export type { VaultAdminState, VaultKeyPair } from '@pluxel/core/vault'

export type SecurityAuditEvent = SecurityEvent

export type SecurityOverview = Readonly<{
	adminAccess: AdminAccessOverview
	vault: Readonly<{ enabled: true; state: VaultAdminState }>
}>

export type RuntimeSecurityClient = Readonly<{
	readOverview(): Promise<SecurityOverview>
	listEvents(limit?: number): Promise<readonly SecurityAuditEvent[]>
	vault: Readonly<{
		metadata(scope: VaultMetadataScope): Promise<VaultMetadata>
		unlock(): Promise<VaultAdminState>
		ensureHostKey(): Promise<Readonly<{ publicKey: string }>>
		generateDeployKey(): Promise<VaultKeyPair>
		setDeployRecipients(publicKeys: readonly string[]): Promise<VaultAdminState>
	}>
}>
