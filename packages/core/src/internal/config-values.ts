import { base64ToBytes } from './base64'
import {
	configBytesToBase64,
	immutableConfigRecord,
	isConfigDate,
	MAX_CONFIG_DEPTH,
	prepareConfigValue,
	preparedBlobBytes,
	rememberConfigBlobBytes,
} from '../services/config/immutable'

export { immutableConfigRecord }
export { isConfigKey, MAX_CONFIG_DEPTH } from '../services/config/immutable'
export { MAX_DOCUMENT_BYTES } from '../storage/documents'

/** Configuration fields use JSON-compatible values on management transports.
 * A record bearing this discriminator is escaped as ordinary entries. */
const marker = '$pluxel'
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type DataRecord = Readonly<Record<string, unknown>>

function tagged(kind: string, ...args: Json[]): Json {
	return { [marker]: [kind, ...args] }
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
	if (value instanceof Uint8Array) return tagged('bytes', configBytesToBase64(value))
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		const bytes = configBytesToBase64(preparedBlobBytes(value))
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
	let raw: Uint8Array<ArrayBuffer>
	try {
		raw = base64ToBytes(text)
	} catch {
		return invalid()
	}
	if (configBytesToBase64(raw) !== text) return invalid()
	return raw
}

function decodeAttachment(blob: Blob, bytes: Uint8Array, type: string): Blob {
	if (blob.type !== type) return invalid()
	rememberConfigBlobBytes(blob, bytes)
	return blob
}

function decode(value: unknown, depth = 0): unknown {
	if (depth > MAX_CONFIG_DEPTH) return invalid()
	const child = (item: unknown) => decode(item, depth + 1)
	if (value === null || typeof value !== 'object') return value
	if (Array.isArray(value)) return value.map(child)
	const fields = Object.entries(value)
	if (!Object.hasOwn(value, marker))
		return Object.fromEntries(fields.map(([k, v]) => [k, child(v)]))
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
			if (tag.length === 2 && typeof arg === 'string') {
				const date = new Date(arg)
				if (isConfigDate(date) && date.toISOString() === arg) return date
			}
			break
		case 'bytes':
			if (tag.length === 2) return decodeBase64(arg)
			break
		case 'blob':
			if (tag.length === 3 && typeof Blob === 'function' && typeof type === 'string') {
				const bytes = decodeBase64(arg)
				return decodeAttachment(new Blob([bytes], { type }), bytes, type)
			}
			break
		case 'file':
			if (
				tag.length === 5 &&
				typeof File === 'function' &&
				typeof type === 'string' &&
				typeof name === 'string' &&
				Number.isSafeInteger(time)
			) {
				const bytes = decodeBase64(arg)
				return decodeAttachment(new File([bytes], name, { type, lastModified: time }), bytes, type)
			}
			break
		case 'set':
			if (tag.length === 2 && Array.isArray(arg)) {
				const set = new Set(arg.map(child))
				if (set.size === arg.length) return set
			}
			break
		case 'map':
		case 'record':
			if (tag.length === 2 && Array.isArray(arg)) {
				const entries = new Map<unknown, unknown>()
				for (const pair of arg) {
					if (!Array.isArray(pair) || pair.length !== 2) return invalid()
					const key = child(pair[0])
					if (entries.has(key) || (kind === 'record' && typeof key !== 'string')) return invalid()
					entries.set(key, child(pair[1]))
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
