import {
	formatPluginDefinitionReference,
	pluginDefinitionIndexKey,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import type { ConcretePluginDefinitionCandidate } from '@pluxel/core/internal'
import type { PluginControlDescriptorData } from '@pluxel/core/internal/control-manifest'
import { clonePluginExecutionSnapshot, type PluginExecutionSnapshot } from './execution'

export type PluginCatalogErrorCode =
	| 'plugin_definition_collision'
	| 'plugin_definition_role_conflict'
	| 'plugin_optional_abstract_forbidden'

export class PluginCatalogError extends Error {
	override readonly name = 'PluginCatalogError'
	constructor(
		public readonly code: PluginCatalogErrorCode,
		message: string,
	) {
		super(message)
	}
}

/** Immutable public control files produced with one implementation candidate. */
export type PluginControlMaterial = Readonly<{
	snapshot: string
	manifest: Readonly<Record<string, unknown>>
	files: Readonly<Record<string, string>>
}>

export type PluginControlMetadata =
	| Readonly<{
			state: 'available'
			format: 3
			forkable: boolean
			contracts: Readonly<{ config: string | null; instance: string }>
			material?: PluginControlMaterial
	  }>
	| Readonly<{
			state: 'unavailable'
			reason: 'missing' | 'analysis_failed' | 'source_changed'
			message?: string
	  }>

export class PluginControlError extends Error {
	override readonly name = 'PluginControlError'
	constructor(
		readonly code:
			| 'stale_target'
			| 'control_format_unsupported'
			| 'control_material_unavailable'
			| 'control_contract_mismatch',
		message: string,
	) {
		super(message)
	}
}

export function assertPluginControlContract(
	entry: PluginCatalogEntry,
	surface: 'config' | 'instance',
	descriptor: PluginControlDescriptorData,
): void {
	const control = entry.provenance.control
	if (!control || control.state !== 'available')
		throw new PluginControlError(
			'control_material_unavailable',
			`Control declarations are unavailable for ${formatPluginDefinitionReference(entry.address)}`,
		)
	if (control.format !== 3 || descriptor.format !== 3)
		throw new PluginControlError('control_format_unsupported', 'Control format 3 is required')
	const actualForkable = Boolean(entry.candidate.declaration.forkable)
	if (descriptor.forkable !== actualForkable || control.forkable !== actualForkable)
		throw new PluginControlError(
			'control_contract_mismatch',
			`forkable contract mismatch: expected ${String(descriptor.forkable)}, actual ${String(actualForkable)}`,
		)
	const expected = descriptor.contracts[surface]
	if (control.contracts[surface] !== expected)
		throw new PluginControlError(
			'control_contract_mismatch',
			`${surface} contract mismatch: expected ${String(expected)}, actual ${String(control.contracts[surface])}`,
		)
}

function immutableControlValue(value: unknown, depth = 0): unknown {
	if (depth > 128) throw new TypeError('Control metadata exceeds the maximum nesting depth')
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
	if (typeof value === 'number' && Number.isFinite(value)) return value
	if (Array.isArray(value))
		return Object.freeze(value.map((item) => immutableControlValue(item, depth + 1)))
	if (value && typeof value === 'object') {
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== null && prototype !== Object.prototype)
			throw new TypeError('Control metadata must contain plain portable data')
		const result: Record<string, unknown> = Object.create(null)
		for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
			if (!descriptor.enumerable) continue
			if (!('value' in descriptor)) throw new TypeError('Control metadata cannot contain accessors')
			result[key] = immutableControlValue(descriptor.value, depth + 1)
		}
		return Object.freeze(result)
	}
	throw new TypeError('Control metadata must contain plain portable data')
}

function snapshotPluginControl(control: PluginControlMetadata): PluginControlMetadata {
	if (control.state === 'unavailable') return Object.freeze({ ...control })
	if (control.state !== 'available' || control.format !== 3)
		throw new PluginControlError('control_format_unsupported', 'Control format 3 is required')
	if (typeof control.forkable !== 'boolean')
		throw new TypeError('Control metadata requires boolean forkable')
	for (const digest of [control.contracts.config, control.contracts.instance])
		if (digest !== null && !/^sha256:[a-f0-9]{64}$/.test(digest))
			throw new TypeError('Control contracts require a SHA-256 digest')
	return Object.freeze({
		state: 'available',
		format: 3,
		forkable: control.forkable,
		contracts: Object.freeze({ ...control.contracts }),
		...(control.material === undefined
			? {}
			: { material: immutableControlValue(control.material) as PluginControlMaterial }),
	})
}

export type PluginCatalogProvenance = Readonly<{
	/** Physical discovery entries exporting this implementation, including re-exports of a shared or fixed constructor. */
	sourceFiles?: readonly string[]
	/** Immutable execution fact projected to management clients without physical module identity. */
	execution?: PluginExecutionSnapshot
	/** Route-owned artifact/build input. Core must never receive this value. */
	artifactInput?: unknown
	/** Same-candidate declaration contracts and optional public control files. */
	control?: PluginControlMetadata
}>

export type PluginCatalogEntry = Readonly<{
	address: PluginDefinitionAddress
	indexKey: string
	candidate: ConcretePluginDefinitionCandidate
	provenance: PluginCatalogProvenance
}>

export type PluginCatalogSnapshot = Readonly<{
	revision: number
	entries: readonly PluginCatalogEntry[]
	byDefinition: ReadonlyMap<string, PluginCatalogEntry>
	/** Canonical catalog order, reused across policy changes and publication reviews. */
	declarations: ReadonlyMap<string, ConcretePluginDefinitionCandidate['declaration']>
}>

export type PluginDefinitionRole = 'concrete' | 'abstract'

export type PluginDefinitionRoleHistory = ReadonlyMap<
	string,
	Readonly<{
		address: PluginDefinitionAddress
		role: PluginDefinitionRole
	}>
>

export type PluginCatalogEntryInput = Readonly<{
	candidate: ConcretePluginDefinitionCandidate
	provenance?: PluginCatalogProvenance
}>

const EMPTY_PROVENANCE: PluginCatalogProvenance = Object.freeze({})

function snapshotProvenance(
	address: PluginDefinitionAddress,
	provenance: PluginCatalogProvenance,
): PluginCatalogProvenance {
	return Object.freeze({
		...provenance,
		...(provenance.sourceFiles ? { sourceFiles: Object.freeze([...provenance.sourceFiles]) } : {}),
		...(provenance.control === undefined
			? {}
			: { control: snapshotPluginControl(provenance.control) }),
		...(provenance.execution === undefined
			? {}
			: {
					execution: clonePluginExecutionSnapshot(
						provenance.execution,
						`Plugin catalog execution for ${formatPluginDefinitionReference(address)}`,
					),
				}),
	})
}

export function createPluginCatalogSnapshot(
	revision: number,
	inputs: Iterable<PluginCatalogEntryInput>,
): PluginCatalogSnapshot {
	if (!Number.isSafeInteger(revision) || revision < 0) {
		throw new TypeError('[host:catalog] revision must be a non-negative safe integer')
	}

	const entries: PluginCatalogEntry[] = []
	const byDefinition = new Map<string, PluginCatalogEntry>()
	const concreteRoles = new Set<string>()
	const abstractRoles = new Map<string, PluginDefinitionAddress>()

	for (const input of inputs) {
		const address = input.candidate.declaration.address
		const indexKey = pluginDefinitionIndexKey(address)
		if (byDefinition.has(indexKey)) {
			throw new PluginCatalogError(
				'plugin_definition_collision',
				`[host:catalog] duplicate Plugin definition ${formatPluginDefinitionReference(address)}`,
			)
		}
		if (abstractRoles.has(indexKey)) {
			throw roleConflict(address)
		}

		const provides = input.candidate.declaration.provides
		if (provides) {
			const tokenKey = pluginDefinitionIndexKey(provides)
			if (concreteRoles.has(tokenKey) || tokenKey === indexKey) throw roleConflict(provides)
			abstractRoles.set(tokenKey, provides)
		}

		const entry = Object.freeze({
			address,
			indexKey,
			candidate: input.candidate,
			provenance: input.provenance
				? snapshotProvenance(address, input.provenance)
				: EMPTY_PROVENANCE,
		})
		concreteRoles.add(indexKey)
		entries.push(entry)
		byDefinition.set(indexKey, entry)
	}

	// A concrete role can appear after an earlier provider introduced the same abstract role.
	for (const entry of entries) {
		if (abstractRoles.has(entry.indexKey)) throw roleConflict(entry.address)
		for (const optional of [
			...entry.candidate.declaration.optional,
			...entry.candidate.declaration.attachments,
		]) {
			if (!abstractRoles.has(pluginDefinitionIndexKey(optional))) continue
			throw optionalAbstractForbidden(optional)
		}
	}

	entries.sort((left, right) => (left.indexKey < right.indexKey ? -1 : 1))
	return Object.freeze({
		revision,
		entries: Object.freeze(entries),
		byDefinition,
		declarations: new Map(
			entries.map(({ indexKey, candidate }) => [indexKey, candidate.declaration]),
		),
	})
}

/** Capture route facts supplied during Host preparation, reusing the validated declarations. */
export function attachPluginCatalogProvenance(
	snapshot: PluginCatalogSnapshot,
	read: (candidate: ConcretePluginDefinitionCandidate) => PluginCatalogProvenance | undefined,
): PluginCatalogSnapshot {
	let byDefinition: Map<string, PluginCatalogEntry> | undefined
	for (const entry of snapshot.entries) {
		const provenance = read(entry.candidate)
		if (provenance === undefined) continue
		byDefinition ??= new Map(snapshot.byDefinition)
		byDefinition.set(
			entry.indexKey,
			Object.freeze({
				...entry,
				provenance: snapshotProvenance(entry.address, provenance),
			}),
		)
	}
	if (!byDefinition) return snapshot
	const resolved = byDefinition
	return Object.freeze({
		...snapshot,
		entries: Object.freeze(snapshot.entries.map(({ indexKey }) => resolved.get(indexKey)!)),
		byDefinition: resolved,
	})
}

export function emptyPluginCatalogSnapshot(): PluginCatalogSnapshot {
	return createPluginCatalogSnapshot(0, [])
}

export function pluginCatalogEntry(
	catalog: PluginCatalogSnapshot,
	definition: PluginDefinitionAddress,
): PluginCatalogEntry | undefined {
	return catalog.byDefinition.get(pluginDefinitionIndexKey(definition))
}

/**
 * Prepares the host-lifetime definition-role history for a catalog publication.
 *
 * A definition address cannot change between a concrete Plugin and an abstract capability token
 * during one host lifetime, including across an absent intermediate catalog. The returned map is
 * detached from the committed history so publication at the graph PONR is one field assignment.
 */
export function extendPluginDefinitionRoleHistory(
	committed: PluginDefinitionRoleHistory,
	declarations: Iterable<
		Pick<ConcretePluginDefinitionCandidate['declaration'], 'address' | 'provides' | 'optional'> & {
			readonly attachments?: readonly PluginDefinitionAddress[]
		}
	>,
): PluginDefinitionRoleHistory {
	const next = new Map(committed)
	const optionals: PluginDefinitionAddress[] = []
	for (const declaration of declarations) {
		assertRole(next, declaration.address, 'concrete')
		if (declaration.provides) assertRole(next, declaration.provides, 'abstract')
		optionals.push(...declaration.optional, ...(declaration.attachments ?? []))
	}
	for (const optional of optionals) {
		if (next.get(pluginDefinitionIndexKey(optional))?.role === 'abstract')
			throw optionalAbstractForbidden(optional)
	}
	return next
}

function assertRole(
	history: Map<string, Readonly<{ address: PluginDefinitionAddress; role: PluginDefinitionRole }>>,
	address: PluginDefinitionAddress,
	role: PluginDefinitionRole,
): void {
	const key = pluginDefinitionIndexKey(address)
	const previous = history.get(key)
	if (previous && previous.role !== role) throw roleConflict(address)
	if (!previous) history.set(key, Object.freeze({ address, role }))
}

function roleConflict(address: PluginDefinitionAddress): PluginCatalogError {
	return new PluginCatalogError(
		'plugin_definition_role_conflict',
		`[host:catalog] ${formatPluginDefinitionReference(address)} cannot be both a concrete Plugin and an abstract capability token`,
	)
}

function optionalAbstractForbidden(address: PluginDefinitionAddress): PluginCatalogError {
	return new PluginCatalogError(
		'plugin_optional_abstract_forbidden',
		`[host:catalog] optional Plugin dependency ${formatPluginDefinitionReference(address)} cannot bind through an abstract provider role`,
	)
}
