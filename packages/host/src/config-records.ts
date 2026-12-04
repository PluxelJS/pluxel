import { immutableConfigRecord, cloneConfigValue } from '@pluxel/core/internal'
import {
	parsePluginNodeAddress,
	pluginNodeAddressEqual,
	pluginNodeIndexKey,
	type PluginNodeAddress,
	type PluginConfigChange,
} from '@pluxel/core'
import type { PluginConfigRecordSnapshot } from '@pluxel/core/services'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import { assertConfigPaths, removeConfigPaths } from './config-paths'
import { parseHostInputMode, type HostInputMode } from './input-mode'

export type { ConfigInputPatch } from '@pluxel/core'
type HostConfigRecordInput = Readonly<{
	owner: PluginNodeAddress
	mode?: HostInputMode
	config?: Readonly<Record<string, unknown>>
}>
export type HostConfigOptions = Readonly<{
	mode?: HostInputMode
	/** Allow unrelated nodes and management to start when one saved config fails validation. */
	startupValidation?: 'strict' | 'isolate'
}>
export type ResolvedHostConfigOptions = Readonly<{
	mode: HostInputMode
	startupValidation: NonNullable<HostConfigOptions['startupValidation']>
	records: readonly HostConfigRecordInput[]
}>
export type ConfigDeclarationSource = Readonly<{
	owner: PluginNodeAddress
	path: readonly string[]
	kind: 'file' | 'env'
	name: string
}>
export type ConfigBindingProof = Readonly<{
	owner: PluginNodeAddress
	schema: StandardSchemaV1
	paths: readonly (readonly string[])[]
}>
type ConfigProvenance = Readonly<{
	sources: readonly ConfigDeclarationSource[]
	bindings: readonly ConfigBindingProof[]
}>
const provenance = new WeakMap<object, ConfigProvenance>()
export function configProvenance(options: object): ConfigProvenance {
	return provenance.get(options) ?? { sources: [], bindings: [] }
}
export function attachConfigProvenance(options: object, facts: ConfigProvenance): void {
	provenance.set(options, facts)
}

export function snapshotHostConfig(
	input: HostConfigOptions = {},
	nodes: readonly HostConfigRecordInput[] = [],
): ResolvedHostConfigOptions {
	assertDataObject(input, 'config', ['mode', 'startupValidation'])
	if (
		input.startupValidation !== undefined &&
		input.startupValidation !== 'strict' &&
		input.startupValidation !== 'isolate'
	)
		throw new TypeError('[host] config.startupValidation must be strict or isolate')
	return snapshotHostConfigRecords({
		mode: parseHostInputMode(input.mode, 'config.mode'),
		startupValidation: input.startupValidation ?? 'strict',
		records: nodes,
	})
}

export function snapshotHostConfigRecords(
	input: ResolvedHostConfigOptions,
): ResolvedHostConfigOptions {
	const records: HostConfigRecordInput[] = []
	const seen = new Set<string>()
	for (const record of dataArray(input.records, 'config records')) {
		assertDataObject(record, 'config record', ['owner', 'mode', 'config'])
		if (record.mode === undefined && record.config === undefined)
			throw new TypeError('[host] config record requires mode or config')
		const owner = parsePluginNodeAddress(record.owner)
		const key = pluginNodeIndexKey(owner)
		if (seen.has(key)) throw new TypeError('[host] config.records duplicates a Plugin node owner')
		seen.add(key)
		records.push(
			Object.freeze({
				owner,
				...(record.mode === undefined
					? {}
					: { mode: parseHostInputMode(record.mode, 'config record.mode') }),
				...(record.config === undefined ? {} : { config: snapshotConfigInput(record.config) }),
			}),
		)
	}
	const result = Object.freeze({ ...input, records: Object.freeze(records) })
	const facts = provenance.get(input)
	if (facts) provenance.set(result, facts)
	return result
}

export function assertDataObject(
	value: unknown,
	label: string,
	fields?: readonly string[],
): asserts value is Record<string, unknown> {
	if (!isRecord(value)) throw new TypeError(`[host] ${label} must be a plain object`)
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string' || (fields && !fields.includes(key)))
			throw new TypeError(`[host] ${label} includes unsupported "${String(key)}"`)
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!
		if (!descriptor.enumerable || !('value' in descriptor))
			throw new TypeError(`[host] ${label} requires enumerable data properties`)
	}
}

export function snapshotConfigInput(value: unknown): Readonly<Record<string, unknown>> {
	assertDataObject(value, 'config input')
	return immutableConfigRecord(value)
}

export function changeConfigInput(
	current: Readonly<Record<string, unknown>> | null,
	change: PluginConfigChange<Readonly<Record<string, unknown>>>,
): Readonly<Record<string, unknown>> | null {
	assertDataObject(change, 'config mutation', ['set', 'remove'])
	if (change.remove !== undefined) assertConfigPaths(change.remove)
	const set = change.set === undefined ? undefined : snapshotConfigInput(change.set)
	const candidate = mergeRecord(undefined, current ?? undefined)
	const removed = removeConfigPaths(candidate, change.remove ?? [])
	const next = mergeRecord(candidate, set)
	if (set === undefined && Object.keys(next).length === 0 && (removed || current === null))
		return null
	return snapshotConfigInput(next)
}

export function mergeConfigRecords(
	base: readonly PluginConfigRecordSnapshot[] | undefined,
	override: readonly PluginConfigRecordSnapshot[] | undefined,
): PluginConfigRecordSnapshot[] {
	const merged: PluginConfigRecordSnapshot[] = []
	for (const entry of [...(base ?? []), ...(override ?? [])]) {
		const owner = parsePluginNodeAddress(entry.owner)
		const index = merged.findIndex((record) => pluginNodeAddressEqual(record.owner, owner))
		const next = { owner, config: mergeRecord(merged[index]?.config, entry.config) }
		if (index < 0) merged.push(next)
		else merged[index] = next
	}
	return merged
}
function dataArray(input: unknown, label: string): unknown[] {
	if (!Array.isArray(input) || Reflect.ownKeys(input).length !== input.length + 1)
		throw new TypeError(`[host] ${label} must be a dense array of data elements`)
	return Array.from({ length: input.length }, (_, index) => {
		const descriptor = Object.getOwnPropertyDescriptor(input, String(index))
		if (!descriptor?.enumerable || !('value' in descriptor))
			throw new TypeError(`[host] ${label} must contain only indexed data elements`)
		return descriptor.value
	})
}
export function composeConfigInput(
	declared: Readonly<Record<string, unknown>> | undefined,
	saved: Readonly<Record<string, unknown>> | undefined,
	mode: HostInputMode,
): Record<string, unknown> {
	if (mode === 'declared-only') return mergeRecord(undefined, declared)
	return mode === 'declared-first' ? mergeRecord(saved, declared) : mergeRecord(declared, saved)
}

export function mergeRecord(
	base: Readonly<Record<string, unknown>> | undefined,
	override: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
	const merged: Record<string, unknown> = Object.create(null)
	for (const [key, value] of Object.entries(base ?? {})) merged[key] = clone(value)
	for (const [key, value] of Object.entries(override ?? {}))
		merged[key] =
			isRecord(merged[key]) && isRecord(value) ? mergeRecord(merged[key], value) : clone(value)
	return merged
}
function clone(value: unknown): unknown {
	return Array.isArray(value)
		? value.map(clone)
		: isRecord(value)
			? mergeRecord(undefined, value)
			: cloneConfigValue(value)
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return (
		!!value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
}
