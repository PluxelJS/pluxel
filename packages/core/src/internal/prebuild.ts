declare const prebuildKeyBrand: unique symbol
declare const prebuildEntryBrand: unique symbol
const PREBUILD_KEY_MARKER = Symbol.for('@pluxel/core/prebuild-key')

const PREBUILD_ID_PATTERN = /^[@A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/

export interface PrebuildEntry<T = any> {
	readonly [prebuildEntryBrand]: T
	readonly key: PrebuildKey<T>
	readonly value: T
}

export interface PrebuildKey<T = unknown> {
	readonly [prebuildKeyBrand]: (value: T) => T
	readonly id: string
	parse(raw: unknown): T
	entry(value: T): PrebuildEntry<T>
}

export interface DefinePrebuildOptions<T> {
	/** Globally unique artifact identifier (for example `@pluxel/commands/search`). */
	readonly id: string
	/** Validate and normalize a raw prebuild artifact at the Host trust boundary. */
	parse(raw: unknown): T
}

export type PrebuildReader = <T>(key: PrebuildKey<T>) => T | undefined

type KeyMetadata = Readonly<{
	id: string
	parse: (raw: unknown) => unknown
}>

type EntryMetadata = Readonly<{
	id: string
	key: PrebuildKey<unknown>
	value: unknown
}>

const keyRegistry = new WeakMap<object, KeyMetadata>()
const entryRegistry = new WeakMap<object, EntryMetadata>()
const applicationPrebuilds = new WeakMap<Function, Readonly<Record<string, unknown>>>()

const defineOptionsFields = new Set(['id', 'parse'])

function assertPlainObject(
	input: unknown,
	label: string,
	allowedFields?: ReadonlySet<string>,
): asserts input is Record<string, unknown> {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(input))
	) {
		throw new TypeError(`${label} must be a plain object`)
	}
	for (const key of Reflect.ownKeys(input)) {
		if (typeof key !== 'string' || (allowedFields && !allowedFields.has(key))) {
			throw new TypeError(`${label} includes unsupported "${String(key)}"`)
		}
		const descriptor = Object.getOwnPropertyDescriptor(input, key)!
		if (!descriptor.enumerable || !('value' in descriptor)) {
			throw new TypeError(`${label}.${key} must be an enumerable data property`)
		}
	}
}

export function assertPrebuildId(id: unknown, label = 'definePrebuild id'): asserts id is string {
	if (typeof id !== 'string' || !PREBUILD_ID_PATTERN.test(id)) {
		throw new TypeError(
			`${label} must be a non-empty identifier matching ${PREBUILD_ID_PATTERN.source}`,
		)
	}
}

export function definePrebuild<T>(options: DefinePrebuildOptions<T>): PrebuildKey<T> {
	assertPlainObject(options, 'definePrebuild options', defineOptionsFields)
	const { id, parse } = options
	assertPrebuildId(id)
	if (typeof parse !== 'function') {
		throw new TypeError('definePrebuild options.parse must be a function')
	}

	const validate = (raw: unknown): T => {
		const parsed = parse(raw)
		if (parsed === undefined) {
			throw new TypeError(`Prebuild key "${id}" parse() must not return undefined`)
		}
		return parsed
	}

	const key = Object.freeze({
		[PREBUILD_KEY_MARKER]: true as const,
		id,
		parse: validate,
		entry(value: T): PrebuildEntry<T> {
			const parsed = validate(value)
			const item = Object.freeze({
				key,
				value: parsed,
			}) as unknown as PrebuildEntry<T>
			entryRegistry.set(item, { id, key: key as unknown as PrebuildKey<unknown>, value: parsed })
			return item
		},
	}) as unknown as PrebuildKey<T>
	keyRegistry.set(key, { id, parse: validate })
	return key
}

export function isPrebuildKey(value: unknown): value is PrebuildKey<unknown> {
	return Boolean(value && typeof value === 'object' && keyRegistry.has(value))
}

function requireKeyMetadata(key: unknown): KeyMetadata {
	if (!key || typeof key !== 'object') {
		throw new TypeError('[core.prebuild] Expected a PrebuildKey created by definePrebuild()')
	}
	const meta = keyRegistry.get(key)
	if (!meta) {
		if (Reflect.get(key, PREBUILD_KEY_MARKER) === true) {
			throw new TypeError('[core.prebuild] Detached or foreign PrebuildKey is not accepted')
		}
		throw new TypeError('[core.prebuild] Expected a PrebuildKey created by definePrebuild()')
	}
	return meta
}

export function snapshotPrebuildEntries(
	entries: readonly PrebuildEntry[] | undefined,
	label = '[core] prebuild',
): readonly PrebuildEntry[] | undefined {
	if (entries === undefined) return undefined
	if (!Array.isArray(entries)) {
		throw new TypeError(`${label} must be an array of PrebuildEntry items`)
	}
	const seen = new Set<string>()
	const out: PrebuildEntry[] = []
	for (let index = 0; index < entries.length; index++) {
		if (!Object.hasOwn(entries, index)) {
			throw new TypeError(`${label}[${index}] must not be a sparse array hole`)
		}
		const item = entries[index]
		const meta = item && typeof item === 'object' ? entryRegistry.get(item) : undefined
		if (!meta) {
			throw new TypeError(`${label}[${index}] must be created with PrebuildKey.entry(value)`)
		}
		if (seen.has(meta.id)) {
			throw new TypeError(`${label} contains duplicate PrebuildKey "${meta.id}"`)
		}
		seen.add(meta.id)
		out.push(item!)
	}
	return out.length === 0 ? undefined : Object.freeze(out)
}

export function snapshotRawPrebuildRecord(
	raw: unknown,
	label = '[core] rawPrebuild',
): Readonly<Record<string, unknown>> | undefined {
	if (raw === undefined) return undefined
	assertPlainObject(raw, label)
	const copy: Record<string, unknown> = Object.create(null)
	let count = 0
	for (const [id, value] of Object.entries(raw)) {
		assertPrebuildId(id, `${label} key`)
		if (value === undefined) continue
		copy[id] = value
		count++
	}
	return count === 0 ? undefined : Object.freeze(copy)
}

const emptyPrebuildReader: PrebuildReader = <T>(key: PrebuildKey<T>): T | undefined => {
	requireKeyMetadata(key)
	return undefined
}

export function createPrebuildReader(
	rawRecords?: Readonly<Record<string, unknown>>,
	entries?: readonly PrebuildEntry[],
): PrebuildReader {
	const validatedEntries = snapshotPrebuildEntries(entries)
	const validatedRaw = snapshotRawPrebuildRecord(rawRecords)
	if (!validatedRaw && !validatedEntries) return emptyPrebuildReader

	const explicitById = new Map<string, EntryMetadata>()
	for (const item of validatedEntries ?? []) {
		const meta = entryRegistry.get(item)!
		explicitById.set(meta.id, meta)
	}
	const parsedCache = new Map<
		string,
		{ readonly key: PrebuildKey<unknown>; readonly value: unknown }
	>()

	return <T>(key: PrebuildKey<T>): T | undefined => {
		const meta = requireKeyMetadata(key)
		const cached = parsedCache.get(meta.id)
		if (cached) {
			if (cached.key !== key) {
				throw new TypeError(
					`[core.prebuild] Conflicting PrebuildKey definitions for id "${meta.id}"`,
				)
			}
			return cached.value as T
		}
		const explicit = explicitById.get(meta.id)
		if (explicit) {
			if (explicit.key !== key) {
				throw new TypeError(
					`[core.prebuild] Conflicting PrebuildKey definitions for id "${meta.id}"`,
				)
			}
			parsedCache.set(meta.id, { key: explicit.key, value: explicit.value })
			return explicit.value as T
		}
		if (!validatedRaw || !Object.hasOwn(validatedRaw, meta.id)) return undefined
		const parsed = meta.parse(validatedRaw[meta.id])
		parsedCache.set(meta.id, { key: key as PrebuildKey<unknown>, value: parsed })
		return parsed as T
	}
}

/** @internal Compiler lowering hook binding AOT prebuild data to an application factory. */
export function __bindApplicationPrebuild<F extends (...args: any[]) => any>(
	factory: F,
	raw: Readonly<Record<string, unknown>>,
): F {
	if (typeof factory !== 'function') {
		throw new TypeError('[core.prebuild] Expected an application factory function')
	}
	const normalized = snapshotRawPrebuildRecord(raw, '[core.prebuild] application prebuild')
	if (normalized) applicationPrebuilds.set(factory, normalized)
	return factory
}

/** @internal Read compiler-bound AOT prebuild data attached to an application factory. */
export function __readApplicationPrebuild(
	factory: (...args: any[]) => any,
): Readonly<Record<string, unknown>> | undefined {
	return applicationPrebuilds.get(factory)
}
