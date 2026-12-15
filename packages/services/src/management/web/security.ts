import type { SecurityEvent } from '@pluxel/core/internal'
import type { ManagementAccessOverview } from '../services/management-access/types'
import type {
	VaultAdminState,
	VaultKeyPair,
	VaultListOptions,
	VaultMetadata,
	VaultMetadataScope,
	VaultProvisionChange,
	VaultScopeUsage,
	VaultUnlockOptions,
} from '@pluxel/core/vault'

export type { ManagementAccessOverview } from '../services/management-access/types'
export type { VaultAdminState, VaultKeyPair, VaultScopeUsage } from '@pluxel/core/vault'

export type SecurityAuditEvent = SecurityEvent

/** Authentication belongs to the session. The result carries no credential contents. */
export type VaultProvisionWireChange = Pick<
	VaultProvisionChange,
	'owner' | 'namespace' | 'key' | 'kind'
> &
	({ action: 'delete' } | { action: 'set'; payload: ReadableStream<Uint8Array> })

export const VAULT_PROVISION_BYTES: number = 16 * 1024 * 1024

export type SecurityOverview = Readonly<{
	managementAccess: ManagementAccessOverview
	vault: Readonly<{ enabled: true; state: VaultAdminState }>
}>

export type RuntimeSecurityClient = Readonly<{
	readOverview(): Promise<SecurityOverview>
	listEvents(limit?: number): Promise<readonly SecurityAuditEvent[]>
	vault: Readonly<{
		scopes(): Promise<readonly VaultScopeUsage[]>
		metadata(
			scope: VaultMetadataScope,
			options?: Omit<VaultListOptions, 'signal'>,
		): Promise<VaultMetadata>
		unlock(options?: Pick<VaultUnlockOptions, 'identity'>): Promise<VaultAdminState>
		ensureHostKey(): Promise<Readonly<{ publicKey: string }>>
		generateVaultDeployKey(): Promise<VaultKeyPair>
		setDeployRecipients(publicKeys: readonly string[]): Promise<VaultAdminState>
		rotateDataKey(): Promise<VaultAdminState>
		rotateHostKey(): Promise<VaultAdminState>
		provision(change: VaultProvisionChange): Promise<void>
	}>
}>
