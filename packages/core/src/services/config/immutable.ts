type ConfigRecord = Record<string, unknown>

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
const attachments = new WeakSet<object>()
const mutable = new WeakSet<object>()
const blobSource = new WeakMap<Blob, Blob>()
const blobBytes = new WeakMap<Blob, Uint8Array>()
const preparing = new WeakMap<Blob, Promise<void>>()

/** Plain frozen records retain their revision identity. Rich records must be lent by value. */
export function exposeConfigRecord(value: Readonly<ConfigRecord>): Readonly<ConfigRecord> {
	return mutable.has(value) ? immutableConfigRecord(value) : value
}

export function cloneConfigValue(
	value: unknown,
	ancestors = new Set<object>(),
	path = '$',
): unknown {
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
	if (snapshots.has(value) && !mutable.has(value)) return value
	if (ancestors.has(value)) {
		throw new TypeError(`[ConfigService] Config output at ${path} contains a cycle`)
	}
	ancestors.add(value)
	try {
		if (Array.isArray(value)) {
			if (Object.getPrototypeOf(value) !== Array.prototype)
				throw new TypeError(`[ConfigService] Unsupported array subclass at ${path}`)
			return cloneConfigArray(value, ancestors, path)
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
				Number.isFinite(value.getTime())
			)
				copy = new Date(value.getTime())
			else if (value instanceof Map && Object.getPrototypeOf(value) === Map.prototype) {
				copy = new Map(
					[...value].map(([k, v], i) => [
						cloneConfigValue(k, ancestors, `${path}.key[${i}]`),
						cloneConfigValue(v, ancestors, `${path}.value[${i}]`),
					]),
				)
			} else if (value instanceof Set && Object.getPrototypeOf(value) === Set.prototype) {
				copy = new Set([...value].map((v, i) => cloneConfigValue(v, ancestors, `${path}[${i}]`)))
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
				// Standard Blob bytes and File metadata are immutable. Clone the wrapper before exposing it.
				const attachment =
					typeof File !== 'undefined' && value instanceof File
						? new File([value], value.name, { type: value.type, lastModified: value.lastModified })
						: new Blob([value], { type: value.type })
				blobSource.set(attachment, blobSource.get(value) ?? value)
				copy = attachment
			} else throw new TypeError(`[ConfigService] Unsupported config value at ${path}`)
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
			if (!key || key.includes('\0') || ['__proto__', 'constructor', 'prototype'].includes(key))
				throw new TypeError(`[ConfigService] Unsafe config field at ${path}.${key}`)
			const child = cloneConfigValue(descriptor.value, ancestors, `${path}.${key}`)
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
): unknown {
	const out: unknown[] = []
	for (let index = 0; index < value.length; index++) {
		const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index))
		if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
			throw new TypeError(
				`[ConfigService] Config output at ${path}[${index}] must be an enumerable data property`,
			)
		}
		const child = cloneConfigValue(descriptor.value, ancestors, `${path}[${index}]`)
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
	return Object.freeze(out)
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
	function visit(item: unknown): void {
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
			for (const [key, child] of item) {
				visit(key)
				visit(child)
			}
		} else if (item instanceof Set || Array.isArray(item)) {
			for (const child of item) visit(child)
		} else if (!(item instanceof Uint8Array) && !(item instanceof Date)) {
			for (const child of Object.values(item)) visit(child)
		}
	}
	visit(value)
	if (tasks.length > 0) await Promise.all(tasks)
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
