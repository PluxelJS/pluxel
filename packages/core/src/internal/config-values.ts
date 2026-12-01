import {
	immutableConfigRecord,
	prepareConfigValue,
	preparedBlobBytes,
} from '../services/config/immutable'

export { immutableConfigRecord }

/** Configuration fields use JSON-compatible values on management transports.
 * A record bearing this discriminator is escaped as ordinary entries. */
const marker = '$pluxel'
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type DataRecord = Readonly<Record<string, unknown>>

function tagged(kind: string, ...args: Json[]): Json {
	return { [marker]: [kind, ...args] }
}

function base64(bytes: Uint8Array): string {
	let binary = ''
	for (let i = 0; i < bytes.length; i += 8192)
		binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
	return btoa(binary)
}

function encode(value: unknown): Json {
	if (value === undefined) return tagged('undefined')
	if (value === null) return null
	if (typeof value === 'string' || typeof value === 'boolean') return value
	if (typeof value === 'number')
		return Number.isFinite(value) && !Object.is(value, -0)
			? value
			: tagged('number', Object.is(value, -0) ? '-0' : String(value))
	if (typeof value === 'bigint') return tagged('bigint', String(value))
	if (value instanceof Date) return tagged('date', value.toISOString())
	if (value instanceof Uint8Array) return tagged('bytes', base64(value))
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		const bytes = base64(preparedBlobBytes(value))
		return typeof File !== 'undefined' && value instanceof File
			? tagged('file', bytes, value.type, value.name, value.lastModified)
			: tagged('blob', bytes, value.type)
	}
	if (value instanceof Map)
		return tagged(
			'map',
			[...value].map(([k, v]) => [encode(k), encode(v)]),
		)
	if (value instanceof Set) return tagged('set', [...value].map(encode))
	if (Array.isArray(value)) return value.map(encode)
	const entries = Object.entries(value as DataRecord).map(
		([key, item]) => [key, encode(item)] as [string, Json],
	)
	return Object.hasOwn(value as object, marker)
		? tagged('record', entries)
		: Object.fromEntries(entries)
}

export async function encodeConfigRecord(value: DataRecord): Promise<Record<string, unknown>> {
	const snapshot = immutableConfigRecord(value)
	await prepareConfigValue(snapshot)
	return encode(snapshot) as Record<string, unknown>
}

function invalid(): never {
	throw new TypeError('Invalid management config encoding')
}
function decodeBase64(text: unknown): Uint8Array<ArrayBuffer> {
	if (typeof text !== 'string') return invalid()
	const raw = Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
	if (base64(raw) !== text) return invalid()
	return raw
}

function decode(value: unknown): unknown {
	if (value === null || typeof value !== 'object') return value
	if (Array.isArray(value)) return value.map(decode)
	const fields = Object.entries(value)
	if (!Object.hasOwn(value, marker))
		return Object.fromEntries(fields.map(([k, v]) => [k, decode(v)]))
	const tag = (value as DataRecord)[marker]
	if (fields.length !== 1 || !Array.isArray(tag)) return invalid()
	const [kind, arg, type, name, time] = tag
	switch (kind) {
		case 'undefined':
			if (tag.length === 1) return undefined
			break
		case 'number':
			if (tag.length === 2 && ['NaN', 'Infinity', '-Infinity', '-0'].includes(arg))
				return Number(arg)
			break
		case 'bigint':
			if (tag.length === 2 && typeof arg === 'string' && /^(?:0|-?[1-9]\d*)$/.test(arg))
				return BigInt(arg)
			break
		case 'date':
			if (tag.length === 2 && typeof arg === 'string' && new Date(arg).toISOString() === arg)
				return new Date(arg)
			break
		case 'bytes':
			if (tag.length === 2) return decodeBase64(arg)
			break
		case 'blob':
			if (tag.length === 3 && typeof Blob === 'function' && typeof type === 'string')
				return new Blob([decodeBase64(arg)], { type })
			break
		case 'file':
			if (
				tag.length === 5 &&
				typeof File === 'function' &&
				typeof type === 'string' &&
				typeof name === 'string' &&
				Number.isSafeInteger(time)
			)
				return new File([decodeBase64(arg)], name, { type, lastModified: time })
			break
		case 'set':
			if (tag.length === 2 && Array.isArray(arg)) {
				const set = new Set(arg.map(decode))
				if (set.size === arg.length) return set
			}
			break
		case 'map':
		case 'record':
			if (tag.length === 2 && Array.isArray(arg)) {
				const entries = new Map<unknown, unknown>()
				for (const pair of arg) {
					if (!Array.isArray(pair) || pair.length !== 2) return invalid()
					const key = decode(pair[0])
					if (entries.has(key) || (kind === 'record' && typeof key !== 'string')) return invalid()
					entries.set(key, decode(pair[1]))
				}
				return kind === 'map' ? entries : Object.fromEntries(entries)
			}
	}
	return invalid()
}

/** Validate a decoded record and isolate native values from the transport's buffers. */
export function decodeConfigRecord(value: DataRecord): DataRecord {
	return immutableConfigRecord(decode(value) as DataRecord)
}

export { configValueEqual } from '../services/config/immutable'
