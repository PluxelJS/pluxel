import { VaultError } from './error'
import { VAULT_IDENTITY_ENV } from './options'
import type { VaultKeyPair } from './types'

export const MAX_IDENTITY_BYTES: number = 1024 * 1024
const MAX_RECIPIENTS = 64

/** Parse native age key files, including age-keygen headers and trailing newlines. */
export function parseAgeIdentities(raw?: string): string[] {
	if (raw === undefined) return []
	if (typeof raw !== 'string' || raw.length > MAX_IDENTITY_BYTES)
		throw new VaultError('invalid_config', 'Invalid Vault age identity input.')
	const identities = [
		...new Set(
			raw
				.split(/\r?\n/)
				.map((line) => line.split('#', 1)[0]!.trim())
				.filter(Boolean),
		),
	]
	if (identities.length > MAX_RECIPIENTS)
		throw new VaultError('invalid_config', 'Vault age identity list is too large.')
	return identities
}

export async function ageRecipients(identities: readonly string[]): Promise<string[]> {
	if (identities.length === 0) return []
	const { identityToRecipient } = await import('age-encryption')
	try {
		return await Promise.all(identities.map((key) => identityToRecipient(key)))
	} catch {
		throw new VaultError('invalid_config', 'Invalid Vault age identity.')
	}
}

export async function encryptAge(
	recipients: readonly string[],
	plain: Uint8Array,
): Promise<Uint8Array> {
	if (
		!Array.isArray(recipients) ||
		recipients.length === 0 ||
		recipients.length > MAX_RECIPIENTS ||
		recipients.some((recipient) => typeof recipient !== 'string' || recipient.length > 8192)
	)
		throw new VaultError('invalid_config', 'Vault requires between 1 and 64 valid age recipients.')
	const { Encrypter } = await import('age-encryption')
	const cipher = new Encrypter()
	try {
		for (const recipient of new Set(recipients)) cipher.addRecipient(recipient)
		return await cipher.encrypt(plain)
	} catch {
		throw new VaultError('invalid_config', 'Invalid Vault age recipient.')
	}
}

/** Generate a native age deployment key. The private key is exposed only when explicitly read. */
export async function generateVaultDeployKey(
	envName: string = VAULT_IDENTITY_ENV,
): Promise<VaultKeyPair> {
	const { generateIdentity } = await import('age-encryption')
	const privateKey = await generateIdentity()
	const recipients = await ageRecipients([privateKey])
	const publicKey = recipients[0]!
	const keyPair = { privateKey, publicKey, envName }
	Object.defineProperty(keyPair, Symbol.for('nodejs.util.inspect.custom'), {
		value: () => ({ publicKey, envName, privateKey: '[REDACTED]' }),
	})
	return Object.freeze(keyPair)
}
