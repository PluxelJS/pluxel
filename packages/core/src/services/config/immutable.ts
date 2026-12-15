type ConfigRecord = Record<string, unknown>

export const MAX_CONFIG_DEPTH = 64
export const MAX_CONFIG_KEY_LENGTH = 256

const reservedKeys = new Set(['__proto__', 'constructor', 'prototype', '<<'])

export function isConfigKey(
	key: unknown,
	maxLength: number = MAX_CONFIG_KEY_LENGTH,
): key is string {
	return (
		typeof key === 'string' &&
		key.length > 0 &&
		key.length <= maxLength &&
		!key.includes('\0') &&
		!reservedKeys.has(key)
	)
}

export function isConfigDate(value: Date): boolean {
	const year = value.getUTCFullYear()
	return year >= 0 && year <= 9999
}

/** Clone and deeply freeze the portable data tree produced by a Plugin config schema. */
export function immutableConfigRecord(value: Readonly<ConfigRecord>): Readonly<ConfigRecord> {
	if (
		!value ||
		typeof value !== 'object' ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	) {
		throw new TypeError('[ConfigService] Config record must be a plain object')
	}
	return cloneConfigValue(value) as Readonly<ConfigRecord>
}

type AttachmentProperties = {
	symbols: ReadonlySet<symbol>
	sliceConstructor?: PropertyDescriptor
}
const attachmentProperties = new WeakMap<object, AttachmentProperties>()
const snapshots = new WeakSet<object>()
const snapshotHeights = new WeakMap<object, number>()
const attachments = new WeakSet<object>()
const mutable = new WeakSet<object>()
const blobSource = new WeakMap<Blob, Blob>()
const blobBytes = new WeakMap<Blob, Uint8Array>()
const preparing = new WeakMap<Blob, Promise<void>>()

/** Plain frozen records retain their revision identity. Rich records must be lent by value. */
export function exposeConfigRecord(value: Readonly<ConfigRecord>): Readonly<ConfigRecord> {
	return mutable.has(value) ? immutableConfigRecord(value) : value
}

/**
 * Produce a distinct-identity immutable config record for one owner field slice.
 * Already-frozen plain snapshots skip recursive cloning and validation.
 */
export function sliceImmutableConfigRecord(
	record: Readonly<ConfigRecord>,
	excludedKeys?: Readonly<Record<string, true>>,
): Readonly<ConfigRecord> {
	if (snapshots.has(record) && !mutable.has(record)) {
		const copy: ConfigRecord = {}
		const hasExcluded = excludedKeys !== undefined
		for (const key in record) {
			if (!Object.hasOwn(record, key)) continue
			if (hasExcluded && Object.hasOwn(excludedKeys, key)) continue
			Object.defineProperty(copy, key, {
				value: record[key],
				enumerable: true,
				writable: false,
				configurable: false,
			})
		}
		Object.freeze(copy)
		snapshots.add(copy)
		snapshotHeights.set(copy, snapshotHeights.get(record) ?? 1)
		return copy
	}
	if (!excludedKeys) return immutableConfigRecord({ ...record })
	const filtered: ConfigRecord = {}
	for (const key in record) {
		if (!Object.hasOwn(record, key) || Object.hasOwn(excludedKeys, key)) continue
		filtered[key] = record[key]
	}
	return immutableConfigRecord(filtered)
}

export function cloneConfigValue(
	value: unknown,
	ancestors: Set<object> = new Set<object>(),
	path = '$',
	depth = 0,
): unknown {
	if (depth > MAX_CONFIG_DEPTH)
		throw new TypeError(`[ConfigService] Config at ${path} exceeds maximum nesting depth`)
	if (value === null) return null
	switch (typeof value) {
		case 'string':
		case 'boolean':
		case 'bigint':
		case 'undefined':
		case 'number':
			return value
		case 'object':
			break
		default:
			throw new TypeError(`[ConfigService] Config at ${path} must be portable data`)
	}
	if (snapshots.has(value) && !mutable.has(value)) {
		if (depth + (snapshotHeights.get(value) ?? 0) > MAX_CONFIG_DEPTH)
			throw new TypeError(`[ConfigService] Config at ${path} exceeds maximum nesting depth`)
		return value
	}
	if (ancestors.has(value)) {
		throw new TypeError(`[ConfigService] Config output at ${path} contains a cycle`)
	}
	ancestors.add(value)
	try {
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype)
				throw new TypeError(`[ConfigService] Unsupported array subclass at ${path}`)
			return cloneConfigArray(value, ancestors, path, depth)
		}
		if (
			value instanceof Date ||
			value instanceof Map ||
			value instanceof Set ||
			value instanceof Uint8Array ||
			(typeof Blob !== 'undefined' && value instanceof Blob)
		) {
			if (
				(value instanceof Date || value instanceof Map || value instanceof Set) &&
				Reflect.ownKeys(value).length > 0
			)
				throw new TypeError(`[ConfigService] Unexpected property at ${path}`)
			let copy: object
			if (
				value instanceof Date &&
				Object.getPrototypeOf(value) === Date.prototype &&
				isConfigDate(value)
			)
				copy = new Date(value.getTime())
			else if (value instanceof Map && Object.getPrototypeOf(value) === Map.prototype) {
				copy = new Map(
					[...value].map(([k, v], i) => [
						cloneConfigValue(k, ancestors, `${path}.key[${i}]`, depth + 1),
						cloneConfigValue(v, ancestors, `${path}.value[${i}]`, depth + 1),
					]),
				)
			} else if (value instanceof Set && Object.getPrototypeOf(value) === Set.prototype) {
				copy = new Set(
					[...value].map((v, i) => cloneConfigValue(v, ancestors, `${path}[${i}]`, depth + 1)),
				)
			} else if (
				value instanceof Uint8Array &&
				Object.getPrototypeOf(value) === Uint8Array.prototype
			) {
				if (Object.hasOwn(value, 'length') || Reflect.ownKeys(value).length !== value.length)
					throw new TypeError(`[ConfigService] Unexpected byte-array property at ${path}`)
				copy = new Uint8Array(value)
			} else if (
				typeof Blob !== 'undefined' &&
				value instanceof Blob &&
				(Object.getPrototypeOf(value) === Blob.prototype ||
					(typeof File !== 'undefined' && Object.getPrototypeOf(value) === File.prototype))
			) {
				assertAttachmentProperties(value, path)
				if (
					typeof File !== 'undefined' &&
					value instanceof File &&
					!Number.isSafeInteger(value.lastModified)
				)
					throw new TypeError(`[ConfigService] Invalid File timestamp at ${path}`)
				// Standard Blob bytes and File metadata are immutable. Clone the wrapper before exposing it.
				const attachment =
					typeof File !== 'undefined' && value instanceof File
						? new File([value], value.name, { type: value.type, lastModified: value.lastModified })
						: new Blob([value], { type: value.type })
				blobSource.set(attachment, blobSource.get(value) ?? value)
				copy = attachment
			} else throw new TypeError(`[ConfigService] Unsupported config value at ${path}`)
			if (copy instanceof Map || copy instanceof Set) {
				const duplicate = duplicateConfigKeyIndex(copy.keys())
				if (duplicate !== undefined)
					throw new TypeError(
						`[ConfigService] Duplicate config collection key at ${path}[${duplicate}]`,
					)
			}
			if (typeof Blob !== 'undefined' && copy instanceof Blob) attachments.add(copy)
			if (copy instanceof Map) {
				for (const [key, child] of copy)
					if (attachments.has(key) || attachments.has(child)) {
						attachments.add(copy)
						break
					}
			} else if (copy instanceof Set) {
				for (const child of copy)
					if (attachments.has(child)) {
						attachments.add(copy)
						break
					}
			}
			snapshots.add(copy)
			mutable.add(copy)
			return copy
		}
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) {
			throw new TypeError(
				`[ConfigService] Config output at ${path} must contain only plain objects and arrays`,
			)
		}
		const out: ConfigRecord = prototype === null ? Object.create(null) : {}
		let height = 0
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== 'string') {
				throw new TypeError(`[ConfigService] Config output at ${path} has a symbol key`)
			}
			const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
			if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
				throw new TypeError(
					`[ConfigService] Config output at ${path}.${key} must be an enumerable data property`,
				)
			}
			if (!isConfigKey(key))
				throw new TypeError(`[ConfigService] Unsafe config field at ${path}.${key}`)
			const child = cloneConfigValue(descriptor.value, ancestors, `${path}.${key}`, depth + 1)
			height = Math.max(height, childHeight(child))
			if (child && typeof child === 'object') {
				if (mutable.has(child)) mutable.add(out)
				if (attachments.has(child)) attachments.add(out)
			}
			Object.defineProperty(out, key, {
				value: child,
				writable: true,
				enumerable: true,
				configurable: true,
			})
		}
		snapshots.add(out)
		snapshotHeights.set(out, height)
		return Object.freeze(out)
	} finally {
		ancestors.delete(value)
	}
}

function assertAttachmentProperties(value: Blob, path: string): void {
	const prototype = Object.getPrototypeOf(value)
	let intrinsic = attachmentProperties.get(prototype)
	if (!intrinsic) {
		const reference =
			typeof File !== 'undefined' && value instanceof File
				? new File([], '', { lastModified: 0 })
				: new Blob()
		intrinsic = {
			symbols: new Set(Object.getOwnPropertySymbols(reference)),
			// Node's native Blob.slice() adds this own descriptor, while browser Blobs inherit it.
			sliceConstructor:
				prototype === Blob.prototype
					? Object.getOwnPropertyDescriptor(reference.slice(), 'constructor')
					: undefined,
		}
		attachmentProperties.set(prototype, intrinsic)
	}
	for (const key of Reflect.ownKeys(value)) {
		const actual = Object.getOwnPropertyDescriptor(value, key)!
		if (typeof key === 'symbol' && intrinsic.symbols.has(key) && 'value' in actual) continue
		const expected = intrinsic.sliceConstructor
		if (
			key === 'constructor' &&
			expected &&
			'value' in actual &&
			actual.value === expected.value &&
			actual.writable === expected.writable &&
			actual.enumerable === expected.enumerable &&
			actual.configurable === expected.configurable
		)
			continue
		throw new TypeError(`[ConfigService] Unexpected attachment property at ${path}`)
	}
}

function cloneConfigArray(
	value: readonly unknown[],
	ancestors: Set<object>,
	path: string,
	depth: number,
): unknown {
	const out: unknown[] = []
	let height = 0
	for (let index = 0; index < value.length; index++) {
		const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index))
		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new TypeError(
				`[ConfigService] Config output at ${path}[${index}] must be an enumerable data property`,
			)
		}
		const child = cloneConfigValue(descriptor.value, ancestors, `${path}[${index}]`, depth + 1)
		height = Math.max(height, childHeight(child))
		if (child && typeof child === 'object') {
			if (mutable.has(child)) mutable.add(out)
			if (attachments.has(child)) attachments.add(out)
		}
		out.push(child)
	}
	for (const key of Reflect.ownKeys(value)) {
		if (key === 'length') continue
		if (typeof key === 'symbol') {
			throw new TypeError(`[ConfigService] Config output at ${path} has a symbol key`)
		}
		const index = Number(key)
		if (Number.isInteger(index) && index >= 0 && index < value.length && String(index) === key) {
			continue
		}
		throw new TypeError(`[ConfigService] Config output at ${path}.${key} is not portable data`)
	}
	snapshots.add(out)
	snapshotHeights.set(out, height)
	return Object.freeze(out)
}

function childHeight(value: unknown): number {
	return 1 + (value !== null && typeof value === 'object' ? (snapshotHeights.get(value) ?? 0) : 0)
}

/** Attach the already decoded bytes to an immutable native attachment. */
export function rememberConfigBlobBytes(blob: Blob, bytes: Uint8Array): void {
	blobBytes.set(blob, bytes)
}

/** Value equality for collection keys. Ordered maps preserve entry order. Sets compare as sets. */
export function duplicateConfigKeyIndex(values: Iterable<unknown>): number | undefined {
	const primitives = new Set()
	const complex = new Set<string>()
	let index = 0
	for (const value of values) {
		if (value === null || typeof value !== 'object') {
			if (primitives.has(value)) return index
			primitives.add(value)
		} else {
			const key = configKeyFingerprint(value)
			if (key !== undefined) {
				if (complex.has(key)) return index
				complex.add(key)
			}
		}
		index++
	}
	return undefined
}

function configKeyFingerprint(value: unknown): string | undefined {
	if (value === null || typeof value !== 'object') {
		switch (typeof value) {
			case 'number':
				return `number:${Object.is(value, -0) ? '-0' : value}`
			case 'bigint':
				return `bigint:${value}`
			default:
				return `${typeof value}:${JSON.stringify(value)}`
		}
	}
	if (value instanceof Date) return `date:${value.getTime()}`
	if (value instanceof Uint8Array) return `bytes:${configBytesToBase64(value)}`
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		const bytes = blobBytes.get(blobSource.get(value) ?? value)
		if (!bytes) return undefined
		const fields = [value.type, configBytesToBase64(bytes)]
		return typeof File !== 'undefined' && value instanceof File
			? `file:${JSON.stringify([...fields, value.name, value.lastModified])}`
			: `blob:${JSON.stringify(fields)}`
	}
	const entries =
		value instanceof Map
			? [...value].map(([key, item]) => configKeyParts([key, item]))
			: value instanceof Set || Array.isArray(value)
				? [...value].map(configKeyFingerprint)
				: Object.keys(value)
						.sort()
						.map((key) => {
							const child = configKeyFingerprint((value as ConfigRecord)[key])
							return child === undefined ? undefined : `${JSON.stringify(key)}:${child}`
						})
	if (entries.some((entry) => entry === undefined)) return undefined
	if (value instanceof Set) entries.sort()
	const kind =
		value instanceof Map
			? 'map'
			: value instanceof Set
				? 'set'
				: Array.isArray(value)
					? 'array'
					: 'record'
	return `${kind}:[${entries.join(',')}]`
}

function configKeyParts(values: readonly unknown[]): string | undefined {
	const parts = values.map(configKeyFingerprint)
	return parts.some((part) => part === undefined) ? undefined : `[${parts.join(',')}]`
}

export function configBytesToBase64(bytes: Uint8Array): string {
	let binary = ''
	for (let i = 0; i < bytes.length; i += 8192)
		binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
	return btoa(binary)
}

async function prepareBlob(source: Blob): Promise<void> {
	try {
		const bytes = await Blob.prototype.arrayBuffer.call(source)
		blobBytes.set(source, new Uint8Array(bytes))
	} finally {
		preparing.delete(source)
	}
}

/** Materialize bytes only when a comparison needs opaque Blob/File payloads. */
export async function prepareConfigValue(value: unknown): Promise<void> {
	const tasks: Promise<void>[] = []
	const collectionKeys: Array<{ collection: Map<unknown, unknown> | Set<unknown>; path: string }> =
		[]
	function visit(item: unknown, path: string): void {
		if (!item || typeof item !== 'object' || (snapshots.has(item) && !attachments.has(item))) return
		if (typeof Blob !== 'undefined' && item instanceof Blob) {
			const source = blobSource.get(item) ?? item
			if (blobBytes.has(source)) return
			let pending = preparing.get(source)
			if (!pending) {
				pending = prepareBlob(source)
				preparing.set(source, pending)
			}
			tasks.push(pending)
		} else if (item instanceof Map) {
			collectionKeys.push({ collection: item, path })
			let index = 0
			for (const [key, child] of item) {
				visit(key, `${path}.key[${index}]`)
				visit(child, `${path}.value[${index++}]`)
			}
		} else if (item instanceof Set) {
			collectionKeys.push({ collection: item, path })
			let index = 0
			for (const child of item) visit(child, `${path}[${index++}]`)
		} else if (Array.isArray(item)) {
			item.forEach((child, index) => visit(child, `${path}[${index}]`))
		} else if (!(item instanceof Uint8Array) && !(item instanceof Date)) {
			for (const [key, child] of Object.entries(item)) visit(child, `${path}.${key}`)
		}
	}
	visit(value, '$')
	if (tasks.length > 0) await Promise.all(tasks)
	for (const { collection, path } of collectionKeys) {
		const duplicate = duplicateConfigKeyIndex(collection.keys())
		if (duplicate !== undefined)
			throw new TypeError(
				`[ConfigService] Duplicate config collection key at ${path}[${duplicate}]`,
			)
	}
}

export function configValueEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true
	if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
	if (left instanceof Date || right instanceof Date)
		return left instanceof Date && right instanceof Date && left.getTime() === right.getTime()
	if (left instanceof Uint8Array || right instanceof Uint8Array)
		return (
			left instanceof Uint8Array &&
			right instanceof Uint8Array &&
			left.length === right.length &&
			left.every((v, i) => v === right[i])
		)
	if (typeof Blob !== 'undefined' && (left instanceof Blob || right instanceof Blob)) {
		if (
			!(left instanceof Blob && right instanceof Blob) ||
			left.type !== right.type ||
			left.size !== right.size
		)
			return false
		if (
			typeof File !== 'undefined' &&
			(left instanceof File || right instanceof File) &&
			!(
				left instanceof File &&
				right instanceof File &&
				left.name === right.name &&
				left.lastModified === right.lastModified
			)
		)
			return false
		const l = blobSource.get(left) ?? left,
			r = blobSource.get(right) ?? right
		if (l === r) return true
		const a = blobBytes.get(l),
			b = blobBytes.get(r)
		return !!a && !!b && configValueEqual(a, b)
	}
	if (left instanceof Map || right instanceof Map) {
		if (!(left instanceof Map && right instanceof Map) || left.size !== right.size) return false
		const pairs = right.entries()
		for (const [key, value] of left) {
			const next = pairs.next().value!
			if (!configValueEqual(key, next[0]) || !configValueEqual(value, next[1])) return false
		}
		return true
	}
	if (left instanceof Set || right instanceof Set) {
		if (!(left instanceof Set && right instanceof Set) || left.size !== right.size) return false
		const values = right.values()
		for (const item of left) if (!configValueEqual(item, values.next().value)) return false
		return true
	}
	if (Array.isArray(left) !== Array.isArray(right)) return false
	const a = left as ConfigRecord,
		b = right as ConfigRecord
	const keys = Object.keys(a)
	return (
		keys.length === Object.keys(b).length &&
		keys.every((k) => Object.hasOwn(b, k) && configValueEqual(a[k], b[k]))
	)
}

/** @internal The encoder owns the record and only reads these bytes after preparation. */
export function preparedBlobBytes(blob: Blob): Uint8Array {
	const bytes = blobBytes.get(blobSource.get(blob) ?? blob)
	if (!bytes) throw new Error('Config attachment has not been prepared')
	return bytes
}
