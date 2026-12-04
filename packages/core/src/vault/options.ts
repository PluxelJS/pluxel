import type { VaultServiceConfig, VaultStorageLimits } from './types'

export const MAX_RELEASE_PLAIN_BYTES = 16 * 1024 * 1024
export const MAX_RELEASE_CIPHER_BYTES = MAX_RELEASE_PLAIN_BYTES + 1024 * 1024
export const VAULT_IDENTITY_ENV = 'PLUXEL_VAULT_DEPLOY_IDENTITY'

export function vaultLimits(input: VaultStorageLimits = {}): Required<VaultStorageLimits> {
	if (
		!input ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	)
		throw new TypeError('[core.vault] limits must be a plain object')
	for (const field of Reflect.ownKeys(input)) {
		if (field !== 'valueBytes' && field !== 'namespaceBytes' && field !== 'blobBytes')
			throw new TypeError('[core.vault] unknown Vault size limit')
		const value = Object.getOwnPropertyDescriptor(input, field)!
		if (
			!('value' in value) ||
			!Number.isSafeInteger(value.value) ||
			value.value < 1 ||
			value.value > MAX_RELEASE_PLAIN_BYTES
		)
			throw new TypeError('[core.vault] size limits must be from 1 byte to 16 MiB')
	}
	return Object.freeze({
		valueBytes: input.valueBytes ?? MAX_RELEASE_PLAIN_BYTES,
		namespaceBytes: input.namespaceBytes ?? MAX_RELEASE_PLAIN_BYTES,
		blobBytes: input.blobBytes ?? MAX_RELEASE_PLAIN_BYTES,
	})
}

export function snapshotVaultConfig(input: VaultServiceConfig = {}): Readonly<VaultServiceConfig> {
	if (
		!input ||
		typeof input !== 'object' ||
		(Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
	)
		throw new TypeError('[core.vault] config must be an object')
	const data = input as Record<string, unknown>
	for (const key of Reflect.ownKeys(data)) {
		if (!('value' in Object.getOwnPropertyDescriptor(data, key)!))
			throw new TypeError('[core.vault] config cannot contain accessors')
	}
	const backend = input.backend ?? 'bindings'
	if (!['bindings', 'encrypted', 'sealed'].includes(backend))
		throw new TypeError('[core.vault] unknown Vault backend')
	for (const key of Reflect.ownKeys(data)) {
		if (
			![
				'backend',
				'deployIdentity',
				...(backend !== 'bindings' ? ['deployIdentityEnv'] : []),
				'durable',
				...(backend === 'sealed' ? ['ciphertext'] : []),
				...(backend === 'encrypted' ? ['seed', 'hostIdentity', 'limits'] : []),
			].includes(String(key))
		)
			throw new TypeError(`[core.vault] Unknown option: ${String(key)}`)
	}
	if (
		input.deployIdentity !== undefined &&
		(backend === 'bindings' || typeof input.deployIdentity !== 'string')
	)
		throw new TypeError('[core.vault] deployIdentity requires an encrypted or sealed Vault')
	if (input.durable !== undefined && typeof input.durable !== 'boolean')
		throw new TypeError('[core.vault] durable must be a boolean')
	if (backend !== 'encrypted' && input.durable)
		throw new TypeError('[core.vault] durable storage requires the encrypted backend')
	if (
		input.deployIdentityEnv !== undefined &&
		(typeof input.deployIdentityEnv !== 'string' ||
			!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(input.deployIdentityEnv))
	)
		throw new TypeError('[core.vault] deployIdentityEnv must be an environment variable name')
	if (input.backend === 'sealed') {
		if (
			!(input.ciphertext instanceof Uint8Array) ||
			input.ciphertext.length === 0 ||
			input.ciphertext.length > MAX_RELEASE_CIPHER_BYTES
		)
			throw new TypeError('[core.vault] sealed Vault requires ciphertext of 1 byte to 17 MiB')
		return Object.freeze({ ...input, ciphertext: Uint8Array.from(input.ciphertext) })
	}
	if (input.backend === 'encrypted') {
		if (
			input.seed !== undefined &&
			(!(input.seed instanceof Uint8Array) ||
				input.seed.length === 0 ||
				input.seed.length > MAX_RELEASE_CIPHER_BYTES)
		)
			throw new TypeError('[core.vault] seed must be ciphertext of 1 byte to 17 MiB')
		if (input.hostIdentity !== undefined && input.hostIdentity !== false)
			throw new TypeError('[core.vault] hostIdentity only accepts false')
		return Object.freeze({
			...input,
			limits: vaultLimits(input.limits),
			...(input.seed === undefined ? {} : { seed: Uint8Array.from(input.seed) }),
		})
	}
	return Object.freeze({ ...input })
}
