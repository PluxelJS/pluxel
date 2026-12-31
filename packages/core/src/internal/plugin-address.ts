import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { encodePluginNodeAddressBytes, type PluginNodeAddress } from '../plugins/runtime/identity'

const utf8Encoder = new TextEncoder()

export function sha256Hex(input: string | Uint8Array): string {
	return bytesToHex(sha256(typeof input === 'string' ? utf8Encoder.encode(input) : input))
}

export function pluginNodePhysicalKey(input: PluginNodeAddress): string {
	return sha256Hex(encodePluginNodeAddressBytes(input))
}
