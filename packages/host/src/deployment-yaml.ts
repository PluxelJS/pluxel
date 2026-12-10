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
	visit,
	type ScalarNode,
	type ScalarStyleRule,
} from 'js-yaml'
import { stringify as stringifyYaml } from 'yaml'
import {
	configBytesToBase64,
	duplicateConfigKeyIndex,
	isConfigDate,
	isConfigKey,
	MAX_CONFIG_DEPTH,
	MAX_DOCUMENT_BYTES,
	prepareConfigValue,
	rememberConfigBlobBytes,
} from '@pluxel/core/internal'

/** Distinguish an explicitly ordered mapping from the carrier for ordinary YAML mappings. */
class OrderedMapping extends Map<unknown, unknown> {}
const unsafeInteger = Symbol('unsafe YAML integer')

/** A value constructor can discover a problem after parsing. Retain its path for source lookup. */
export class YamlValueError extends TypeError {
	override readonly name = 'YamlValueError'
	readonly code = 'invalid_yaml_value'
	readonly path: (string | number)[] = []
}

export class YamlDocumentSizeError extends RangeError {
	override readonly name = 'YamlDocumentSizeError'
	readonly code = 'yaml_document_too_large'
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
		rememberConfigBlobBytes(value, bytes)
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
		resolve: (s) => (/^(?:0|-?[1-9]\d*)$/.test(s) ? BigInt(s) : NOT_RESOLVED),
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
	defineScalarTag(binaryTag.tagName, { ...binaryTag, represent: configBytesToBase64 }),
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

function materializeChild(
	key: string | number,
	value: unknown,
	depth: number,
	deployment: boolean,
) {
	try {
		return materialize(value, depth, deployment)
	} catch (cause) {
		const error =
			cause instanceof YamlValueError
				? cause
				: new YamlValueError(cause instanceof Error ? cause.message : String(cause), { cause })
		error.path.unshift(key)
		throw error
	}
}

function materialize(value: unknown, depth: number, deployment: boolean): unknown {
	// A deployment adds three mapping levels around each Plugin config record.
	if (depth > MAX_CONFIG_DEPTH + (deployment ? 3 : 0))
		throw new YamlValueError('YAML exceeds maximum nesting depth')
	const childDepth = depth + 1
	if (value === unsafeInteger)
		throw new YamlValueError('Unsafe YAML integer; quote it or use !bigint')
	if (value instanceof Date && !isConfigDate(value))
		throw new YamlValueError('Date outside YAML timestamp range')
	if (value instanceof Attachment) return value.materialize()
	if (value instanceof OrderedMapping || value instanceof Set) {
		const entries = Array.from(value.keys(), (key, index) =>
			materializeChild(value instanceof Set ? index : `key[${index}]`, key, childDepth, deployment),
		)
		const duplicate = duplicateConfigKeyIndex(entries)
		if (duplicate !== undefined) {
			const error = new YamlValueError('Duplicate complex YAML collection key')
			error.path.push(value instanceof Set ? duplicate : `key[${duplicate}]`)
			throw error
		}
		if (value instanceof Set) return new Set(entries)
		return new Map(
			Array.from(value.values(), (child, index) => [
				entries[index],
				materializeChild(`value[${index}]`, child, childDepth, deployment),
			]),
		)
	}
	if (value instanceof Map) {
		const result: Record<string, unknown> = Object.create(null)
		for (const [key, v] of value) {
			// Whole documents also carry canonical Plugin addresses as keys. Config records
			// are checked at their own root when the structured deployment is assembled.
			if (!isConfigKey(key, deployment ? Infinity : undefined)) {
				const error = new YamlValueError(
					'YAML mappings require safe string keys; use !!omap for typed keys',
				)
				if (typeof key === 'string' || typeof key === 'number' || typeof key === 'boolean')
					error.path.push(String(key))
				throw error
			}
			result[key] = materializeChild(key, v, childDepth, deployment)
		}
		return result
	}
	return Array.isArray(value)
		? value.map((child, index) => materializeChild(index, child, childDepth, deployment))
		: value
}

export function loadDeploymentYaml(text: string, deployment = false): unknown {
	// UTF-8 uses between one and three bytes per UTF-16 code unit, including surrogate pairs.
	if (text.length > MAX_DOCUMENT_BYTES / 3) {
		const lowerBound = text.length > MAX_DOCUMENT_BYTES
		const bytes = lowerBound ? text.length : new TextEncoder().encode(text).byteLength
		if (bytes > MAX_DOCUMENT_BYTES)
			throw new YamlDocumentSizeError(
				deployment
					? `pluxel.yaml is ${lowerBound ? 'at least ' : ''}${bytes} UTF-8 bytes; limit is ${MAX_DOCUMENT_BYTES}`
					: `YAML exceeds the ${MAX_DOCUMENT_BYTES}-byte document limit`,
			)
	}
	return materialize(load(text, { schema, filename: 'pluxel.yaml', maxAliases: 0 }), 0, deployment)
}

async function printable(value: unknown): Promise<unknown> {
	if (value instanceof Date && !isConfigDate(value))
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
		for (const [k, v] of value) {
			const key = await printable(k)
			items.set(key, await printable(v))
		}
		return items
	}
	if (value instanceof Set) return new Set(await Promise.all(Array.from(value, printable)))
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
	await prepareConfigValue(value)
	// js-yaml probes styles with recursive regular expressions. Emit large scalars as
	// quoted YAML after presentation so the probe never receives a multi-megabyte value.
	const largeScalars = new Map<string, string>()
	const token = /__pluxel_scalar_\d+__/g
	const quoteLarge: ScalarStyleRule = (layout) => {
		if (largeScalars.has(layout.node.value)) layout.style = SCALAR_STYLE.DOUBLE_QUOTED
	}
	return dump(await printable(value), {
		schema: writeSchema,
		noRefs: true,
		flowLevel: flow ? 0 : -1,
		lineWidth: -1,
		scalarStyleRules: [quoteLarge, quoteAddress, ...Object.values(DEFAULT_SCALAR_STYLE_RULES)],
		transform(documents) {
			const large: ScalarNode[] = []
			visit(documents, (node) => {
				if (node.kind === 'scalar' && node.value.length > 16_384) large.push(node)
			})
			if (large.length === 0) return
			const occupied = new Set<string>()
			visit(documents, (node) => {
				if (node.kind !== 'scalar') return
				for (const match of node.value.matchAll(token)) occupied.add(match[0])
			})
			let index = 0
			for (const node of large) {
				let key: string
				do key = `__pluxel_scalar_${index++}__`
				while (occupied.has(key))
				largeScalars.set(
					key,
					stringifyYaml(node.value, {
						defaultStringType: 'QUOTE_DOUBLE',
						doubleQuotedAsJSON: true,
						lineWidth: 0,
						// Keep line breaks in quotes so a local CST splice needs no extra indentation.
						blockQuote: false,
					}).trimEnd(),
				)
				node.value = key
			}
		},
	})
		.replaceAll(
			/"(__pluxel_scalar_\d+__)"/g,
			(match, key: string) => largeScalars.get(key) ?? match,
		)
		.replace(/\n$/, '')
}
