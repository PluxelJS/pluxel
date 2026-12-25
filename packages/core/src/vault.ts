/** Plugin-owned credential storage and explicit administrative state. */
export { VaultError, type VaultErrorCode } from './vault/error'
export type * from './vault/types'
export { inspectVaultRelease, sealVault } from './vault/archive'
export { generateVaultDeployKey } from './vault/age'
