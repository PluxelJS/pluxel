import { createHash } from 'node:crypto'

export const SHA256_HEX: RegExp = /^[a-f\d]{64}$/

export function sha256(input: Uint8Array | string): string {
	const value = createHash('sha256').update(input).digest('hex')
	if (!SHA256_HEX.test(value)) throw new Error('unreachable SHA-256 state')
	return value
}
