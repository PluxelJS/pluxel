import type { HostRuntime } from '../plugin-targets'
import type { PluginDefinitionAddress } from '../plugins/runtime/identity'

declare const prebuildKeyBrand: unique symbol
declare const prebuildEntryBrand: unique symbol
declare const encodedPrebuildBrand: unique symbol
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

/** @internal Opaque lazy per-key JSON payload produced by `__decodePrebuildPayload`. */
export interface EncodedPrebuildPayload {
	readonly [encodedPrebuildBrand]: true
}

/** @internal Raw prebuild backing accepted by Core (`EncodedPrebuildPayload` or plain object). */
export type PrebuildRawSource = Readonly<Record<string, unknown>> | EncodedPrebuildPayload

export type PluxelPrebuildPackage = Readonly<{
	/** Package name declared in `package.json` (or fallback directory basename). */
	name: string
	/** Canonical package root directory on disk. */
	root: string
	/** Whether this package was bundled into the build closure or kept external (`modules` delivery). */
	source: 'bundled' | 'external'
	/**
	 * Read a verified package-level prebuild fragment emitted under `<artifactRoot>/prebuild/manifest.json`
	 * during `vp pack` (`pluginPackage({ prebuild })`). Returns `undefined` when live source files
	 * from this package are compiled directly.
	 */
	readFragment<T>(key: PrebuildKey<T>): Promise<T | undefined>
}>

export type PluxelPrebuildPackageFragment<T> = Readonly<{
	package: PluxelPrebuildPackage
	value: T
}>

export type PluxelEvaluateTransform = Readonly<{
	/** Package specifier exporting the pure projection function executed inside the isolated evaluator realm. */
	module: string
	/** Named export invoked with `(values: readonly unknown[], ...args) => unknown | Promise<unknown>`. */
	exportName: string
	/** Optional JSON-serializable arguments passed after `values`. */
	args?: readonly unknown[]
}>

export type PluxelEvaluateDeclarationsOptions = Readonly<{
	/** Package specifiers exporting the target declaration helper (for example `['@pluxel/commands/pluxel']`). */
	sources: readonly string[]
	/** Exported helper name identifying declarative bindings (for example `'definePluginCommands'`). */
	importedName: string
	/**
	 * Canonical package roots to skip (for example packages already satisfied by verified
	 * package-level prebuild fragments from `readPackageFragments()`).
	 */
	excludePackageRoots?: ReadonlySet<string>
	/**
	 * Optional pure projection executed inside the isolated evaluator Worker realm before crossing
	 * the structured-clone boundary (avoids WeakMap / function serialization limits).
	 */
	transform?: PluxelEvaluateTransform
}>

export interface PluxelPackagePrebuildContext {
	readonly root: string
	/** Concrete Plugin definitions discovered in this package compilation. */
	readonly plugins: readonly PluginDefinitionAddress[]
	/** Register an external input file for watch/rebuild invalidation. */
	addWatchFile(file: string): void
	/**
	 * Discover and evaluate reachable top-level declarative bindings (including factory-wrapped calls)
	 * inside a short-lived isolated Node Worker without executing `@Plugin()` classes or platform globals.
	 */
	evaluateDeclarations<T = unknown>(
		options: PluxelEvaluateDeclarationsOptions & { readonly transform: PluxelEvaluateTransform },
	): Promise<T | undefined>
	evaluateDeclarations<T = unknown>(
		options: PluxelEvaluateDeclarationsOptions & { readonly transform?: undefined },
	): Promise<readonly T[]>
}

export interface PluxelPrebuildContext extends PluxelPackagePrebuildContext {
	/** Exact compile-time HostRuntime (`{ target, catalog }`) for this build/environment. */
	readonly runtime: HostRuntime
	/** Reachable Pluxel packages in this compilation (bundled and external), deterministically sorted. */
	readonly packages: readonly PluxelPrebuildPackage[]
	/**
	 * Read all verified package-level prebuild fragments matching `key` across reachable packages
	 * (`<artifactRoot>/prebuild/manifest.json`), without executing those packages' JavaScript.
	 */
	readPackageFragments<T>(key: PrebuildKey<T>): Promise<readonly PluxelPrebuildPackageFragment<T>[]>
}

export interface PluxelPrebuildContributor<T = any> {
	readonly name: string
	readonly key: PrebuildKey<T>
	build(ctx: PluxelPrebuildContext): T | undefined | Promise<T | undefined>
}

export interface PluxelPackagePrebuildContributor<T = any> {
	readonly name: string
	readonly key: PrebuildKey<T>
	build(ctx: PluxelPackagePrebuildContext): T | undefined | Promise<T | undefined>
}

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
const encodedPayloadRegistry = new WeakMap<object, Readonly<Record<string, string>>>()
const applicationPrebuilds = new WeakMap<Function, PrebuildRawSource>()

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
): PrebuildRawSource | undefined {
	if (raw === undefined) return undefined
	if (typeof raw === 'object' && raw !== null && encodedPayloadRegistry.has(raw)) {
		return raw as EncodedPrebuildPayload
	}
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

/**
 * @internal Compiler lowering hook creating a strictly lazy per-key JSON prebuild payload.
 * Payloads are parsed with `JSON.parse()` only on first `ctx.prebuild(key)` access for that key.
 */
export function __decodePrebuildPayload(
	encoded: '' | Readonly<Record<string, string>>,
): EncodedPrebuildPayload | undefined {
	if (encoded === '') return undefined
	assertPlainObject(encoded, '[core.prebuild] encoded prebuild payload')
	const copy: Record<string, string> = Object.create(null)
	let count = 0
	for (const [id, jsonText] of Object.entries(encoded)) {
		assertPrebuildId(id, '[core.prebuild] encoded key')
		if (typeof jsonText !== 'string') {
			throw new TypeError(`[core.prebuild] encoded payload for "${id}" must be a JSON string`)
		}
		copy[id] = jsonText
		count++
	}
	if (count === 0) return undefined
	const handle = Object.freeze(Object.create(null)) as EncodedPrebuildPayload
	encodedPayloadRegistry.set(handle, Object.freeze(copy))
	return handle
}

const emptyPrebuildReader: PrebuildReader = <T>(key: PrebuildKey<T>): T | undefined => {
	requireKeyMetadata(key)
	return undefined
}

export function createPrebuildReader(
	rawRecords?: PrebuildRawSource,
	entries?: readonly PrebuildEntry[],
): PrebuildReader {
	const validatedEntries = snapshotPrebuildEntries(entries)
	const validatedRaw = snapshotRawPrebuildRecord(rawRecords)
	if (!validatedRaw && !validatedEntries) return emptyPrebuildReader

	const encodedMap = validatedRaw ? encodedPayloadRegistry.get(validatedRaw) : undefined
	const plainRaw =
		validatedRaw && !encodedMap ? (validatedRaw as Readonly<Record<string, unknown>>) : undefined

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
		let rawValue: unknown
		if (encodedMap) {
			if (!Object.hasOwn(encodedMap, meta.id)) return undefined
			rawValue = JSON.parse(encodedMap[meta.id]!)
		} else if (plainRaw) {
			if (!Object.hasOwn(plainRaw, meta.id)) return undefined
			rawValue = plainRaw[meta.id]
		} else {
			return undefined
		}
		const parsed = meta.parse(rawValue)
		parsedCache.set(meta.id, { key: key as PrebuildKey<unknown>, value: parsed })
		return parsed as T
	}
}

/** @internal Compiler lowering hook binding AOT prebuild data to an application factory. */
export function __bindApplicationPrebuild<F extends (...args: any[]) => any>(
	factory: F,
	raw: PrebuildRawSource | undefined,
): F {
	if (typeof factory !== 'function') {
		throw new TypeError('[core.prebuild] Expected an application factory function')
	}
	if (raw === undefined) return factory
	const normalized = snapshotRawPrebuildRecord(raw, '[core.prebuild] application prebuild')
	if (normalized) applicationPrebuilds.set(factory, normalized)
	return factory
}

/** @internal Read compiler-bound AOT prebuild data attached to an application factory. */
export function __readApplicationPrebuild(
	factory: (...args: any[]) => any,
): PrebuildRawSource | undefined {
	return applicationPrebuilds.get(factory)
}
