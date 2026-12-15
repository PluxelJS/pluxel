import type { FieldNode } from './fields'
import { resolveLocalizedText } from './localizedText'
import type { ArrayMeta, FormMetaType, FormMetaValueMap } from './meta'

export type FieldData =
	| null
	| boolean
	| number
	| string
	| readonly FieldData[]
	| { readonly [key: string]: FieldData }

type Check = (input: unknown, path: string) => void
type Options = Readonly<Record<string, Check>>

function fail(path: string, message: string): never {
	throw new TypeError(`${path} ${message}`)
}

function propertyPath(path: string, key: string): string {
	return /^[\w$]+$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

/** Read descriptors before copying so accessors are never invoked. */
function dataEntries(input: object, path: string, array: boolean): [string, unknown][] {
	const prototype = Object.getPrototypeOf(input)
	if (
		array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
	) {
		fail(path, `must be a plain ${array ? 'array' : 'object'}`)
	}
	const entries: [string, unknown][] = []
	for (const key of Reflect.ownKeys(input)) {
		if (typeof key !== 'string') fail(path, 'must not contain symbol keys')
		if (array && key === 'length') continue
		const at = array && /^(0|[1-9]\d*)$/.test(key) ? `${path}[${key}]` : propertyPath(path, key)
		const descriptor = Object.getOwnPropertyDescriptor(input, key)
		if (!descriptor || !('value' in descriptor)) fail(at, 'must be a data property')
		if (!descriptor.enumerable) fail(at, 'must be enumerable')
		entries.push([key, descriptor.value])
	}
	return entries
}

function copyData(
	input: unknown,
	path: string,
	omitUndefined = false,
	ancestors = new Set<object>(),
): FieldData {
	if (input === null) return null
	if (typeof input === 'string' || typeof input === 'boolean') return input
	if (typeof input === 'number' && Number.isFinite(input)) return input
	if (typeof input !== 'object') fail(path, 'is not portable data')
	if (ancestors.has(input)) fail(path, 'contains a cycle')
	// Bounds recursion for direct callers. Integrations enforce their own message budgets.
	if (ancestors.size >= 128) fail(path, 'exceeds maximum nesting depth')
	ancestors.add(input)
	try {
		const array = Array.isArray(input)
		const entries = dataEntries(input, path, array)
		if (array) {
			if (
				entries.length !== input.length ||
				entries.some(([key], index) => key !== String(index))
			) {
				fail(path, 'must be a dense array without extra fields')
			}
			return Object.freeze(
				entries.map(([key, value]) => copyData(value, `${path}[${key}]`, omitUndefined, ancestors)),
			)
		}
		return Object.freeze(
			Object.fromEntries(
				entries
					.filter(([, value]) => !omitUndefined || value !== undefined)
					.map(([key, value]) => {
						return [key, copyData(value, propertyPath(path, key), omitUndefined, ancestors)]
					}),
			),
		)
	} finally {
		ancestors.delete(input)
	}
}

function record(input: unknown, path: string): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) fail(path, 'must be an object')
	return input as Record<string, unknown>
}

function options(input: unknown, path: string, checks: Options, required: Options = {}) {
	const data = record(input, path)
	for (const [key, value] of Object.entries(data)) {
		if (Object.hasOwn(required, key)) continue
		if (!Object.hasOwn(checks, key)) fail(propertyPath(path, key), 'is an unsupported field')
		checks[key](value, propertyPath(path, key))
	}
	for (const [key, check] of Object.entries(required)) {
		check(Object.hasOwn(data, key) ? data[key] : undefined, propertyPath(path, key))
	}
}

function shape(checks: Options, required?: Options): Check {
	return (input, path) => options(input, path, checks, required)
}

function each(check: Check): Check {
	return (input, path) => {
		if (!Array.isArray(input)) fail(path, 'must be an array')
		input.forEach((value, index) => check(value, `${path}[${index}]`))
	}
}

function oneOf(...values: readonly (string | number)[]): Check {
	return (input, path) => {
		if (!values.includes(input as string | number))
			fail(path, `must be one of ${values.join(', ')}`)
	}
}

const string: Check = (input, path) => {
	if (typeof input !== 'string') fail(path, 'must be a string')
}
const boolean: Check = (input, path) => {
	if (typeof input !== 'boolean') fail(path, 'must be a boolean')
}
const number: Check = (input, path) => {
	if (typeof input !== 'number' || !Number.isFinite(input)) fail(path, 'must be a finite number')
}
const stringOrNumber: Check = (input, path) => {
	if (typeof input !== 'string') number(input, path)
}
const stringRecord: Check = (input, path) => {
	for (const [key, value] of Object.entries(record(input, path))) {
		string(value, propertyPath(path, key))
	}
}
const badge: Check = (input, path) => {
	if (typeof input !== 'string') options(input, path, { color: string }, { label: string })
}
const sectionOptions = {
	id: string,
	title: string,
	description: string,
	order: number,
	columns: number,
}
const section: Check = (input, path) => {
	if (typeof input !== 'string') options(input, path, sectionOptions)
}
const column = shape({ label: string, placeholder: string, width: stringOrNumber })
const portableValue: Check = () => {} // copyData has already validated its structure

const formOptions = {
	help: string,
	hint: string,
	badge,
	layout: shape({ full: boolean, span: number, align: oneOf('start', 'center', 'end') }),
	hideLabel: boolean,
	hideRequired: boolean,
	disabled: boolean,
	readOnly: boolean,
	hidden: boolean,
} satisfies Partial<Record<keyof FormMetaValueMap['form'], Check>>
const formMeta = shape(
	{
		...formOptions,
		description: string,
		section: shape(sectionOptions, { id: string }),
	},
	{ label: string },
)

const numberFormatOptions = shape({
	localeMatcher: oneOf('lookup', 'best fit'),
	numberingSystem: string,
	style: oneOf('decimal', 'percent', 'currency', 'unit'),
	currency: string,
	currencyDisplay: oneOf('code', 'symbol', 'narrowSymbol', 'name'),
	currencySign: oneOf('standard', 'accounting'),
	unit: string,
	unitDisplay: oneOf('short', 'long', 'narrow'),
	notation: oneOf('standard', 'scientific', 'engineering', 'compact'),
	compactDisplay: oneOf('short', 'long'),
	signDisplay: oneOf('auto', 'never', 'always', 'exceptZero', 'negative'),
	useGrouping(input, path) {
		if (typeof input !== 'boolean') oneOf('auto', 'always', 'min2', 'true', 'false')(input, path)
	},
	minimumIntegerDigits: number,
	minimumFractionDigits: number,
	maximumFractionDigits: number,
	minimumSignificantDigits: number,
	maximumSignificantDigits: number,
	roundingPriority: oneOf('auto', 'morePrecision', 'lessPrecision'),
	roundingIncrement: oneOf(1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000),
	roundingMode: oneOf(
		'ceil',
		'floor',
		'expand',
		'trunc',
		'halfCeil',
		'halfFloor',
		'halfExpand',
		'halfTrunc',
		'halfEven',
	),
	trailingZeroDisplay: oneOf('auto', 'stripIfInteger'),
} satisfies Record<keyof Intl.NumberFormatOptions, Check>)
const numberFormat: Check = (input, path) => {
	numberFormatOptions(input, path)
	try {
		Intl.NumberFormat(undefined, input as Intl.NumberFormatOptions)
	} catch {
		fail(path, 'must contain valid Intl.NumberFormat options')
	}
}

const picklistEntry = shape(
	{ label: string, description: string, group: string, disabled: boolean, accentColor: string },
	{ value: stringOrNumber },
)
const collectionControls = {
	addable: boolean,
	removable: boolean,
	reorderable: boolean,
	addLabel: string,
	emptyHint: string,
}
const arrayOptions = {
	...collectionControls,
	layout: oneOf('list', 'grid', 'picker'),
	columns: number,
	disableAutoGrid: boolean,
	itemLabel: string,
}
const recordOptions = {
	...collectionControls,
	layout: oneOf('table', 'list'),
	editableKey: boolean,
	key: column,
}
const metadata = {
	form: { ...formOptions, title: string, description: string, section },
	string: {
		control: oneOf('text', 'textarea', 'password', 'code'),
		placeholder: string,
		rows: number,
	},
	number: { placeholder: string, step: number, format: numberFormat },
	picklist: {
		control: oneOf('select', 'segmented', 'radio'),
		entries: each(picklistEntry),
		labels: stringRecord,
		disabled: each(stringOrNumber),
		placeholder: string,
		searchable: boolean,
		clearable: boolean,
		max: number,
		create: boolean,
		emptyLabel: string,
	},
	array: { ...arrayOptions, defaultItem: portableValue },
	record: { ...recordOptions, value: column },
	object: {
		variant: oneOf('card', 'stack'),
		columns: number,
		gap: stringOrNumber,
		collapsible: boolean,
		collapsed: boolean,
	},
	union: {
		control: oneOf('select', 'segmented', 'radio', 'switch'),
		labels: stringRecord,
		descriptions: stringRecord,
		placeholder: string,
		searchable: boolean,
		expose: oneOf('auto', 'always', 'never'),
		preserve: boolean,
		compact: boolean,
		discriminator: string,
	},
} satisfies { [K in FormMetaType]: Record<keyof FormMetaValueMap[K], Check> }

export type ResolvedMetaValueMap = {
	form: {
		title?: string
		description?: string
		help?: string
		hint?: string
		badge?: string | { label: string; color?: string }
		section?:
			| string
			| {
					id?: string
					title?: string
					description?: string
					order?: number
					columns?: number
			  }
		layout?: FormMetaValueMap['form']['layout']
		hideLabel?: boolean
		hideRequired?: boolean
		disabled?: boolean
		readOnly?: boolean
		hidden?: boolean
	}
	string: {
		control?: FormMetaValueMap['string']['control']
		placeholder?: string
		rows?: number
	}
	number: {
		placeholder?: string
		step?: number
		format?: FormMetaValueMap['number']['format']
	}
	picklist: {
		entries?: readonly {
			value: string | number
			label?: string
			description?: string
			group?: string
			disabled?: boolean
			accentColor?: string
		}[]
		labels?: Partial<Record<string | number, string>>
		disabled?: readonly (string | number)[]
		placeholder?: string
		searchable?: boolean
		clearable?: boolean
		max?: number
		create?: boolean
		control?: FormMetaValueMap['picklist']['control']
		emptyLabel?: string
	}
	array: {
		layout?: FormMetaValueMap['array']['layout']
		columns?: number
		disableAutoGrid?: boolean
		addable?: boolean
		removable?: boolean
		reorderable?: boolean
		itemLabel?: string
		addLabel?: string
		emptyHint?: string
		defaultItem?: FieldData
	}
	record: {
		layout?: FormMetaValueMap['record']['layout']
		addable?: boolean
		removable?: boolean
		reorderable?: boolean
		editableKey?: boolean
		key?: { label?: string; placeholder?: string; width?: number | string }
		value?: { label?: string; placeholder?: string; width?: number | string }
		addLabel?: string
		emptyHint?: string
	}
	object: FormMetaValueMap['object']
	union: {
		control?: FormMetaValueMap['union']['control']
		labels?: Record<string, string>
		descriptions?: Record<string, string>
		placeholder?: string
		searchable?: boolean
		expose?: FormMetaValueMap['union']['expose']
		preserve?: boolean
		compact?: boolean
		discriminator?: string
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

function resolveTextSlot(value: unknown, locale: string | undefined, path: string): unknown {
	if (value === undefined) return undefined
	return resolveLocalizedText(value, locale, path)
}

function resolveTextRecord(value: unknown, locale: string | undefined, path: string): unknown {
	if (!isPlainObject(value)) return value
	const out: Record<string, unknown> = {}
	for (const [k, v] of Object.entries(value)) {
		if (v !== undefined) out[k] = resolveLocalizedText(v, locale, propertyPath(path, k))
	}
	return out
}

function resolveRecordColumn(value: unknown, locale: string | undefined, path: string): unknown {
	if (!isPlainObject(value)) return value
	return {
		...value,
		...(value.label !== undefined
			? { label: resolveTextSlot(value.label, locale, `${path}.label`) }
			: {}),
		...(value.placeholder !== undefined
			? { placeholder: resolveTextSlot(value.placeholder, locale, `${path}.placeholder`) }
			: {}),
	}
}

function resolveLocalizedMetadata(
	type: FormMetaType,
	input: unknown,
	path: string,
	locale?: string,
): unknown {
	if (!isPlainObject(input)) return input
	switch (type) {
		case 'form': {
			const out: Record<string, unknown> = { ...input }
			for (const key of ['title', 'description', 'help', 'hint'] as const) {
				if (out[key] !== undefined) out[key] = resolveTextSlot(out[key], locale, `${path}.${key}`)
			}
			if (out.badge !== undefined) {
				if (isPlainObject(out.badge) && 'label' in out.badge) {
					out.badge = {
						...out.badge,
						label: resolveTextSlot(out.badge.label, locale, `${path}.badge.label`),
					}
				} else {
					out.badge = resolveTextSlot(out.badge, locale, `${path}.badge`)
				}
			}
			if (out.section !== undefined) {
				if (
					isPlainObject(out.section) &&
					('id' in out.section ||
						'title' in out.section ||
						'description' in out.section ||
						'order' in out.section ||
						'columns' in out.section)
				) {
					out.section = {
						...out.section,
						...(out.section.title !== undefined
							? { title: resolveTextSlot(out.section.title, locale, `${path}.section.title`) }
							: {}),
						...(out.section.description !== undefined
							? {
									description: resolveTextSlot(
										out.section.description,
										locale,
										`${path}.section.description`,
									),
								}
							: {}),
					}
				} else {
					out.section = resolveTextSlot(out.section, locale, `${path}.section`)
				}
			}
			return out
		}
		case 'string':
		case 'number':
			return {
				...input,
				...(input.placeholder !== undefined
					? { placeholder: resolveTextSlot(input.placeholder, locale, `${path}.placeholder`) }
					: {}),
			}
		case 'picklist': {
			const out: Record<string, unknown> = { ...input }
			if (out.placeholder !== undefined)
				out.placeholder = resolveTextSlot(out.placeholder, locale, `${path}.placeholder`)
			if (out.emptyLabel !== undefined)
				out.emptyLabel = resolveTextSlot(out.emptyLabel, locale, `${path}.emptyLabel`)
			if (out.labels !== undefined)
				out.labels = resolveTextRecord(out.labels, locale, `${path}.labels`)
			if (Array.isArray(out.entries)) {
				out.entries = out.entries.map((entry, idx) =>
					isPlainObject(entry)
						? {
								...entry,
								...(entry.label !== undefined
									? { label: resolveTextSlot(entry.label, locale, `${path}.entries[${idx}].label`) }
									: {}),
								...(entry.description !== undefined
									? {
											description: resolveTextSlot(
												entry.description,
												locale,
												`${path}.entries[${idx}].description`,
											),
										}
									: {}),
								...(entry.group !== undefined
									? { group: resolveTextSlot(entry.group, locale, `${path}.entries[${idx}].group`) }
									: {}),
							}
						: entry,
				)
			}
			return out
		}
		case 'array': {
			const out: Record<string, unknown> = { ...input }
			for (const key of ['itemLabel', 'addLabel', 'emptyHint'] as const) {
				if (out[key] !== undefined) out[key] = resolveTextSlot(out[key], locale, `${path}.${key}`)
			}
			return out
		}
		case 'record': {
			const out: Record<string, unknown> = { ...input }
			for (const key of ['addLabel', 'emptyHint'] as const) {
				if (out[key] !== undefined) out[key] = resolveTextSlot(out[key], locale, `${path}.${key}`)
			}
			if (out.key !== undefined) out.key = resolveRecordColumn(out.key, locale, `${path}.key`)
			if (out.value !== undefined)
				out.value = resolveRecordColumn(out.value, locale, `${path}.value`)
			return out
		}
		case 'union': {
			const out: Record<string, unknown> = { ...input }
			if (out.placeholder !== undefined)
				out.placeholder = resolveTextSlot(out.placeholder, locale, `${path}.placeholder`)
			if (out.labels !== undefined)
				out.labels = resolveTextRecord(out.labels, locale, `${path}.labels`)
			if (out.descriptions !== undefined)
				out.descriptions = resolveTextRecord(out.descriptions, locale, `${path}.descriptions`)
			return out
		}
		default:
			return input
	}
}

export function readFieldMetadata<K extends Exclude<FormMetaType, 'array'>>(
	type: K,
	input: FormMetaValueMap[K] | undefined,
	path: string,
	locale?: string,
): ResolvedMetaValueMap[K] {
	const label = `${path || 'field'}.${type}Meta`
	const resolved = input === undefined ? {} : resolveLocalizedMetadata(type, input, label, locale)
	const data = copyData(resolved, label, true)
	options(data, label, metadata[type])
	return data as ResolvedMetaValueMap[K]
}

export function readArrayMetadata(
	input: ArrayMeta | undefined,
	path: string,
	locale?: string,
): {
	options: Omit<ResolvedMetaValueMap['array'], 'defaultItem'> & { defaultItem?: FieldData }
	reason?: string
} {
	const label = `${path || 'field'}.arrayMeta`
	if (input === undefined) return { options: {} }
	const result = Object.fromEntries(dataEntries(record(input, label), label, false))
	const { defaultItem, ...rawOptions } = result
	const resolvedOptions = resolveLocalizedMetadata('array', rawOptions, label, locale)
	const data = copyData(resolvedOptions, label, true)
	options(data, label, arrayOptions)
	const parsed = data as Omit<ResolvedMetaValueMap['array'], 'defaultItem'>
	if (defaultItem === undefined) return { options: parsed }
	try {
		return { options: { ...parsed, defaultItem: copyData(defaultItem, `${label}.defaultItem`) } }
	} catch (error) {
		if (!(error instanceof TypeError)) throw error
		return { options: parsed, reason: error.message }
	}
}

const baseOptions = { name: string }
const baseRequired = {
	kind: string,
	path: string,
	depth: number,
	meta: formMeta,
	required: boolean,
	nullable: boolean,
}

function readNode(input: unknown, path: string, depth: number): void {
	if (depth > 32) fail(path, 'exceeds maximum nesting depth')
	const node = record(input, path)
	if (node.depth !== depth) fail(`${path}.depth`, `must equal its traversal depth (${depth})`)
	const child: Check = (value, at) => readNode(value, at, depth + 1)
	const nullableChild: Check = (value, at) => {
		if (value !== null) child(value, at)
	}
	let optional: Options
	let required: Options = baseRequired
	switch (node.kind) {
		case 'string':
			optional = {
				...metadata.string,
				literal: string,
				minLength: number,
				maxLength: number,
				format: string,
			}
			required = { ...baseRequired, control: metadata.string.control }
			break
		case 'secret':
			optional = { minLength: number, maxLength: number, format: string }
			required = { ...baseRequired, valueKind: oneOf('string', 'json', 'binary') }
			break
		case 'number':
			optional = { ...metadata.number, literal: number, min: number, max: number, integer: boolean }
			break
		case 'boolean':
			optional = { literal: boolean }
			required = { ...baseRequired, control: oneOf('switch') }
			break
		case 'picklist':
			optional = { ...metadata.picklist, options: each(stringOrNumber) }
			required = { ...baseRequired, control: metadata.picklist.control }
			break
		case 'array':
			optional = { ...metadata.array, item: nullableChild, min: number, max: number }
			break
		case 'record':
			optional = {
				...recordOptions,
				value: nullableChild,
				valueMeta: column,
				min: number,
				max: number,
			}
			break
		case 'object':
			optional = metadata.object
			required = { ...baseRequired, fields: each(child) }
			break
		case 'union': {
			const branchField = shape({ replaceValue: boolean }, { key: string, node: child })
			const discriminatorValue: Check = (value, at) => {
				if (value !== null && typeof value !== 'boolean') stringOrNumber(value, at)
			}
			optional = { ...metadata.union, discriminatorField: branchField }
			required = {
				...baseRequired,
				control: metadata.union.control,
				branches: each(shape({ discriminatorValue }, { key: string, fields: each(branchField) })),
				sharedFields: each(branchField),
			}
			break
		}
		case 'unsupported':
			optional = {}
			required = { ...baseRequired, readOnly: boolean, reason: string }
			if (node.readOnly !== true || record(node.meta, `${path}.meta`).readOnly !== true) {
				fail(path, 'must be read-only when kind is unsupported')
			}
			break
		default:
			fail(`${path}.kind`, 'is unsupported')
	}
	options(node, path, { ...baseOptions, ...optional }, required)
	if (node.literal !== undefined && record(node.meta, `${path}.meta`).readOnly !== true) {
		fail(`${path}.meta.readOnly`, 'must be true for a literal field')
	}
}

/** Validate and independently own a portable field tree. */
export function parseFormFields(input: unknown): readonly FieldNode[] {
	const path = 'fields'
	const fields = copyData(input, path)
	each((value, at) => readNode(value, at, 0))(fields, path)
	return fields as unknown as readonly FieldNode[]
}
