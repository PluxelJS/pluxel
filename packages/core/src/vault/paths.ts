import type { Context as PluxelContext } from '../context/Context'
import { pluginNodePhysicalKey } from '../internal/plugin-address'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { VaultError } from './error'
import type { VaultNamespaceOptions } from './types'

const ownerNamespaces = new WeakMap<PluxelContext, string>()

export function validateKey(key: string): void {
	if (
		typeof key !== 'string' ||
		/[\uD800-\uDFFF]/u.test(key) ||
		key.length === 0 ||
		key.length > 512 ||
		[...key].some((character) => character.charCodeAt(0) < 32) ||
		['__proto__', 'prototype', 'constructor'].includes(key)
	)
		throw new VaultError('INVALID_CONFIG', 'Invalid Vault record key.')
}

export function ownerNamespace(
	owner: import('../plugins/runtime/identity').PluginNodeAddress,
	name?: string,
): string {
	if (name !== undefined) validateKey(name)
	const base = `plugin-${pluginNodePhysicalKey(owner)}`
	return name === undefined ? base : `${base}~${encodeURIComponent(name)}`
}

export function namespaceFrom(ctx: PluxelContext, options?: VaultNamespaceOptions): string {
	const address = ctx.pluginInfo?.nodeAddress
	const name = options?.namespace
	if (name !== undefined) validateKey(name)
	if (!address) return name ?? 'default'
	let base = ownerNamespaces.get(ctx)
	if (base === undefined) {
		base = ownerNamespace(address)
		ownerNamespaces.set(ctx, base)
	}
	return name === undefined ? base : `${base}~${encodeURIComponent(name)}`
}

export function scopeId(scope: string): string {
	return bytesToHex(sha256(new TextEncoder().encode(scope)))
}
export function blobFile(scope: string, name: string): string {
	validateKey(name)
	// Lowercase ASCII round-trips on case-insensitive and Unicode-normalizing filesystems.
	const encoded = bytesToHex(new TextEncoder().encode(name))
	const parts: string[] = []
	for (let i = 0; i < encoded.length; i += 180) {
		const chunk = encoded.slice(i, i + 180)
		parts.push(i + 180 < encoded.length ? 'p-' + chunk : 'b-' + chunk + '.blob')
	}
	return `blobs/n-${scopeId(scope)}/${parts.join('/')}`
}

export function blobName(hex: string): string {
	try {
		if (hex !== hex.toLowerCase())
			throw new VaultError('INVALID_FORMAT', 'Noncanonical Vault blob filename.')
		const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(hexToBytes(hex))
		validateKey(name)
		return name
	} catch (cause) {
		throw new VaultError('INVALID_FORMAT', 'Invalid Vault blob filename.', { cause })
	}
}

export function sealedBlobPath(scope: string, name: string): string {
	return `sealed/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`
}
