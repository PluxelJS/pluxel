import type { Context as PluxelContext } from '../context/Context'
import { pluginNodePhysicalKey } from '../internal/plugin-address'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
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

export function validatePublicNamespace(name: string | undefined): void {
	if (name === undefined) return
	validateKey(name)
	if (name.startsWith('$')) throw new VaultError('INVALID_CONFIG', 'Vault namespace is reserved.')
}

export function namespaceFrom(ctx: PluxelContext, options?: VaultNamespaceOptions): string {
	const address = ctx.pluginInfo?.nodeAddress
	const name = options?.namespace
	validatePublicNamespace(name)
	if (!address) return name === undefined ? 'default' : 'host~' + encodeURIComponent(name)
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
	return 'blobs/n-' + scopeId(scope) + '/' + scopeId(name) + '.blob'
}
