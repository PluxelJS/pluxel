export class VaultError extends Error {
	public readonly code:
		| 'READ_ONLY'
		| 'REVISION_CONFLICT'
		| 'ACCESS_DENIED'
		| 'DECRYPT_FAILED'
		| 'INVALID_CONFIG'
		| 'INVALID_FORMAT'
		| 'VALIDATION_FAILED'
		| 'IO'
		| 'MISSING_IDENTITY'

	constructor(code: VaultError['code'], message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'VaultError'
		this.code = code
	}
}

export async function vaultIo<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	try {
		return await run()
	} catch (cause) {
		if (cause instanceof VaultError || (signal?.aborted && Object.is(cause, signal.reason)))
			throw cause
		throw new VaultError('IO', 'Vault storage operation failed.', { cause })
	}
}
