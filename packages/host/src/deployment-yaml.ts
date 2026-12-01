import {
	CORE_SCHEMA,
	DEFAULT_SCALAR_STYLE_RULES,
	SCALAR_STYLE,
	NOT_RESOLVED,
	binaryTag,
	defineMappingTag,
	defineScalarTag,
	defineSequenceTag,
	dump,
	floatCoreTag,
	intCoreTag,
	load,
	omapTag,
	realMapTag,
	setTag,
	timestampTag,
	type ScalarStyleRule,
} from 'js-yaml'

/** Distinguish an explicitly ordered mapping from the carrier for ordinary YAML mappings. */
class OrderedMapping extends Map<unknown, unknown> {}
const unsafeInteger = Symbol('unsafe YAML integer')

/** A value constructor can discover a problem after parsing. Retain its path for source lookup. */
export class YamlValueError extends TypeError {
	readonly path: (string | number)[] = []
}

class Attachment {
	constructor(
		readonly tag: '!file' | '!blob',
		readonly fields: Map<unknown, unknown>,
	) {}
	materialize(): Blob {
		const name = this.tag,
			fields = this.fields
		const file = name === '!file'
		const bytes = fields.get('bytes')
		const type = fields.get('type')
		if (
			!(bytes instanceof Uint8Array) ||
			typeof type !== 'string' ||
			fields.size !== (file ? 4 : 2)
		)
			throw new TypeError(`${name} requires bytes (!!binary) and type`)
		let value: Blob
		if (file) {
			const filename = fields.get('name'),
				lastModified = fields.get('lastModified')
			if (
				typeof File === 'undefined' ||
				typeof filename !== 'string' ||
				!Number.isSafeInteger(lastModified)
			)
				throw new TypeError('!file requires File support, name and integer lastModified')
			value = new File([Uint8Array.from(bytes)], filename, {
				type,
				lastModified: Number(lastModified),
			})
		} else {
			if (typeof Blob === 'undefined') throw new TypeError('!blob requires Blob support')
			value = new Blob([Uint8Array.from(bytes)], { type })
		}
		if (value.type !== type) throw new TypeError(`${name} has a noncanonical media type`)
		return value
	}
}

function attachmentTag(name: '!file' | '!blob') {
	return defineMappingTag(name, {
		...realMapTag,
		finalize: (fields) => new Attachment(name, fields),
		identify: (data) => data instanceof Attachment && data.tag === name,
		represent: (data) => (data as Attachment).fields,
		keys: () => [],
		get: () => undefined,
	})
}

const schema = CORE_SCHEMA.withTags(
	realMapTag,
	binaryTag,
	setTag,
	attachmentTag('!blob'),
	attachmentTag('!file'),
	defineScalarTag(intCoreTag.tagName, {
		...intCoreTag,
		resolve(source, explicit, name) {
			const value = intCoreTag.resolve(source, explicit, name)
			if (typeof value === 'number' && !Number.isSafeInteger(value)) return unsafeInteger
			return value
		},
	}),
	defineScalarTag(timestampTag.tagName, {
		...timestampTag,
		implicit: false,
		resolve(s, explicit, name) {
			if (/\.\d{4}/.test(s)) return NOT_RESOLVED
			return timestampTag.resolve(s, explicit, name)
		},
	}),
	defineScalarTag('!bigint', {
		resolve: (s) => (/^-?(0|[1-9]\d*)$/.test(s) ? BigInt(s) : NOT_RESOLVED),
		identify: (x) => typeof x === 'bigint',
	}),
	defineScalarTag('!undefined', {
		resolve: (s) => (s === '' ? undefined : NOT_RESOLVED),
		identify: (x) => x === undefined,
		represent: () => '',
	}),
	defineSequenceTag(omapTag.tagName, {
		create: () => new OrderedMapping(),
		addItem(map, item) {
			if (!(item instanceof Map) || item.size !== 1) return '!!omap requires single-pair maps'
			const [[key, value]] = item
			if (map.has(key)) return 'Duplicate !!omap key'
			map.set(key, value)
			return undefined
		},
		identify: (x) => x instanceof OrderedMapping,
		represent: (x) => [...(x as OrderedMapping)].map((pair) => new Map([pair])),
	}),
)

const writeSchema = schema.withTags(
	defineScalarTag(intCoreTag.tagName, {
		...intCoreTag,
		identify: (x) => Number.isSafeInteger(x) && !Object.is(x, -0),
	}),
	defineScalarTag(floatCoreTag.tagName, {
		...floatCoreTag,
		identify: (x) => typeof x === 'number' && (!Number.isSafeInteger(x) || Object.is(x, -0)),
		represent: (x) =>
			Number.isInteger(x) && !Number.isSafeInteger(x)
				? x.toExponential()
				: floatCoreTag.represent(x),
	}),
)

/** YAML collection keys have value equality, including objects with reordered fields.
 * Only complex keys pay for a canonical representation; primitive membership stays O(1). */
function assertUniqueComplexKey(seen: Set<string>, key: unknown) {
	if (typeof key !== 'object' || key === null) return
	const canonical = dump(key, { schema: writeSchema, sortKeys: true, flowLevel: 0, noRefs: true })
	if (seen.has(canonical)) throw new TypeError('Duplicate complex YAML collection key')
	seen.add(canonical)
}

function materializeChild(key: string | number, value: unknown) {
	try {
		return materialize(value)
	} catch (cause) {
		const error =
			cause instanceof YamlValueError
				? cause
				: new YamlValueError(cause instanceof Error ? cause.message : String(cause), { cause })
		error.path.unshift(key)
		throw error
	}
}

function materialize(value: unknown): unknown {
	if (value === unsafeInteger)
		throw new YamlValueError('Unsafe YAML integer; quote it or use !bigint')
	if (value instanceof Attachment) return value.materialize()
	if (value instanceof OrderedMapping || value instanceof Set) {
		const seen = new Set<string>()
		if (value instanceof Set)
			return new Set(
				Array.from(value, (item) => {
					const key = materialize(item)
					assertUniqueComplexKey(seen, item)
					return key
				}),
			)
		const result = new Map()
		for (const [input, v] of value) {
			const key = materialize(input)
			assertUniqueComplexKey(seen, input)
			result.set(key, materialize(v))
		}
		return result
	}
	if (value instanceof Map) {
		const result: Record<string, unknown> = Object.create(null)
		for (const [key, v] of value) {
			if (
				typeof key !== 'string' ||
				key === '<<' ||
				!key ||
				key.includes('\0') ||
				['__proto__', 'constructor', 'prototype'].includes(key)
			) {
				const error = new YamlValueError(
					'YAML mappings require safe string keys; use !!omap for typed keys',
				)
				if (typeof key === 'string' || typeof key === 'number' || typeof key === 'boolean')
					error.path.push(String(key))
				throw error
			}
			result[key] = materializeChild(key, v)
		}
		return result
	}
	return Array.isArray(value) ? value.map((child, index) => materializeChild(index, child)) : value
}

export function loadDeploymentYaml(text: string): unknown {
	return materialize(load(text, { schema, filename: 'pluxel.yaml', maxAliases: 0 }))
}

async function printable(value: unknown): Promise<unknown> {
	if (value instanceof Date && (!Number.isFinite(+value) || value.toISOString().length !== 24))
		throw new TypeError('Date outside YAML timestamp range')
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		const fields = new Map<string, unknown>([
			['type', value.type],
			['bytes', new Uint8Array(await value.arrayBuffer())],
		])
		if (typeof File !== 'undefined' && value instanceof File) {
			fields.set('name', value.name)
			fields.set('lastModified', value.lastModified)
			return new Attachment('!file', fields)
		}
		return new Attachment('!blob', fields)
	}
	if (value instanceof Map) {
		const items = new OrderedMapping()
		const seen = new Set<string>()
		for (const [k, v] of value) {
			const key = await printable(k)
			assertUniqueComplexKey(seen, key)
			items.set(key, await printable(v))
		}
		return items
	}
	if (value instanceof Set) {
		const items = await Promise.all(Array.from(value, printable))
		const seen = new Set<string>()
		for (const key of items) assertUniqueComplexKey(seen, key)
		return new Set(items)
	}
	if (Array.isArray(value)) return Promise.all(value.map(printable))
	if (isDeploymentMapping(value)) {
		const result: Record<string, unknown> = Object.create(null)
		for (const [key, child] of Object.entries(value)) result[key] = await printable(child)
		return result
	}
	return value
}

export function isDeploymentMapping(value: unknown): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === 'object' &&
		[null, Object.prototype].includes(Object.getPrototypeOf(value))
	)
}
const quoteAddress: ScalarStyleRule = (layout) => {
	if (layout.node.value.includes('\n')) layout.style = SCALAR_STYLE.DOUBLE_QUOTED
	else if (layout.isKey && layout.node.value.includes('::'))
		layout.style = SCALAR_STYLE.SINGLE_QUOTED
}
export async function dumpDeploymentYaml(value: unknown, flow = false): Promise<string> {
	return dump(await printable(value), {
		schema: writeSchema,
		noRefs: true,
		flowLevel: flow ? 0 : -1,
		lineWidth: -1,
		scalarStyleRules: [quoteAddress, ...Object.values(DEFAULT_SCALAR_STYLE_RULES)],
	}).replace(/\n$/, '')
}
