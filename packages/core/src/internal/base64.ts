const BASE64_CHUNK_SIZE = 8192

type Base64Uint8Array = Uint8Array & {
	toBase64?: () => string
}

type Base64Uint8ArrayConstructor = typeof Uint8Array & {
	fromBase64?: (input: string) => Uint8Array<ArrayBuffer>
}

const nativeToBase64: ((this: Uint8Array) => string) | undefined =
	typeof (Uint8Array.prototype as Base64Uint8Array).toBase64 === 'function'
		? (Uint8Array.prototype as Base64Uint8Array).toBase64
		: undefined

const nativeFromBase64: ((input: string) => Uint8Array<ArrayBuffer>) | undefined =
	typeof (Uint8Array as Base64Uint8ArrayConstructor).fromBase64 === 'function'
		? (Uint8Array as Base64Uint8ArrayConstructor).fromBase64
		: undefined

export function bytesToBase64(bytes: Uint8Array): string {
	if (nativeToBase64 !== undefined) return nativeToBase64.call(bytes)
	let binary = ''
	for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
		binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_SIZE))
	}
	return btoa(binary)
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	if (nativeFromBase64 !== undefined) return nativeFromBase64(base64)
	return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}
