export type VaultErrorCode =
	| 'read_only'
	| 'revision_conflict'
	| 'access_denied'
	| 'decrypt_failed'
	| 'invalid_config'
	| 'invalid_format'
	| 'validation_failed'
	| 'io'
	| 'missing_identity'

export class VaultError extends Error {
	override readonly name = 'VaultError'
	public readonly code: VaultErrorCode

	constructor(code: VaultErrorCode, message: string, options?: ErrorOptions) {
		super(message, options)
		this.code = code
	}
}

export async function vaultIo<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	try {
		return await run()
	} catch (cause) {
		if (cause instanceof VaultError || (signal?.aborted && Object.is(cause, signal.reason)))
			throw cause
		throw new VaultError('io', 'Vault storage operation failed.', { cause })
	}
}
