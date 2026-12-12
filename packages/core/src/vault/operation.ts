import type { Context } from '../context/Context'
import { admitOwnerInvocation, releaseOwnerInvocation } from '../internal/owner-invocations'
import { VaultError } from './error'

/** Admit initialization and the complete operation before either owner can close. */
export async function runVaultOperation<T>(
	ctx: Context,
	run: () => Promise<T>,
	options?: { signal?: AbortSignal },
): Promise<T> {
	const root = admitOwnerInvocation(ctx.root)
	try {
		const owner = ctx === ctx.root ? undefined : admitOwnerInvocation(ctx)
		try {
			checkVaultSignal(options?.signal)
			return await run()
		} finally {
			if (owner) releaseOwnerInvocation(owner)
		}
	} finally {
		releaseOwnerInvocation(root)
	}
}

export function checkVaultSignal(signal?: AbortSignal): void {
	if (signal === undefined) return
	if (
		!signal ||
		typeof signal.throwIfAborted !== 'function' ||
		typeof signal.addEventListener !== 'function'
	)
		throw new VaultError('invalid_config', 'Vault options require an AbortSignal.')
	signal.throwIfAborted()
}
