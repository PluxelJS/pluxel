import type { StandardSchemaV1 } from '@standard-schema/spec'
import {
	createPluginSourceForkTarget,
	DetachedPluginTargetError,
	type PluginSourceForkTarget,
} from '../../internal/plugin-target-store'
import { immutableConfigRecord } from '../../services/config/immutable'
import {
	assertConfigSecretPlacement,
	registerConfigSecretMembers,
} from '../../services/config/secret'
import { isStandardSchemaV1 } from '../../services/config/standardSchema'
import type { BasePlugin } from '../composition/BasePlugin'
import { PLUXEL_SPEC } from '../composition/symbols'
import { consumePluginMarker, getPluginMarker } from '../decorators/marker'
import type { PluginConstructor, PluginToken } from '../types'
import {
	canonicalDefaultNodeAddress,
	canonicalForkNodeAddress,
	parsePluginDefinitionAddress,
	pluginDefinitionIndexKey,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
} from './identity'
import {
	assertLoweringConstructor,
	invalidPluginDeclaration,
	missingPluginDeclaration,
	parsePluginLoweringPayload,
	PluginLoweringError,
	type PluginLoweringHeader,
} from './lowering-abi'
import {
	configPartKeys,
	consumePluginPartDefinitionTree,
	EMPTY_PART_PATH,
	NO_CONFIG_PARTS,
	type PartConfigDeclaration,
	type PluginPartDefinitionTree,
} from './part-definition'

export type PluginDefinitionKind = 'plugin' | 'abstract'

export type PluginDefinitionLoweringPayload = PluginLoweringHeader &
	Readonly<{
		readonly kind: PluginDefinitionKind
		readonly definition: PluginDefinitionAddress
		readonly constructorRequires?: readonly PluginDefinitionAddress[]
		readonly optional?: readonly PluginDefinitionAddress[]
		readonly attachments?: readonly PluginDefinitionAddress[]
		readonly provides?: PluginDefinitionAddress
		readonly forkable?: true
	}>

export type PluginConfigLoweringPayload = PluginLoweringHeader &
	Readonly<{
		readonly fieldName: string
		readonly schema: StandardSchemaV1
		readonly source?: string
	}>

export type PluginRefLoweringPayload = PluginLoweringHeader &
	Readonly<{ readonly definition: PluginDefinitionAddress }>

type PluginDefinitionFacts = Readonly<{
	readonly kind: PluginDefinitionKind
	readonly definition: PluginDefinitionAddress
	/** Ordered by constructor parameter index. */
	readonly constructorRequires: readonly PluginDefinitionAddress[]
	/** Static optional restart edges declared by direct init-time init.optional() calls. */
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments: readonly PluginDefinitionAddress[]
	/** Explicit abstract provider relation from @Plugin({ provides: AbstractToken }). */
	readonly provides?: PluginDefinitionAddress
	readonly forkable: boolean
}>

export type PluginDependencyRequest = Readonly<{
	readonly definition: PluginDefinitionAddress
	readonly mode: 'required' | 'optional'
	/** Empty for a root Plugin request; otherwise the definition-local Part occurrence path. */
	readonly partPath: readonly string[]
}>

type PluginAddressProjection =
	| Readonly<{
			readonly kind: 'abstract'
			readonly definition: PluginDefinitionAddress
	  }>
	| Readonly<{
			readonly kind: 'plugin'
			readonly definition: PluginDefinitionAddress
			readonly defaultNode: PluginDefaultNodeAddress
			readonly forkable: boolean
	  }>

export type PluginConfigDefinition = Readonly<{
	readonly fieldName: string
	readonly schema: StandardSchemaV1
	readonly source?: string
	readonly owner?: PartConfigDeclaration
	readonly parts: readonly Readonly<{
		readonly path: readonly string[]
		readonly declaration?: PartConfigDeclaration
	}>[]
}>

export type ConcretePluginDefinitionDeclaration = Readonly<{
	readonly address: PluginDefinitionAddress
	readonly displayName: string
	readonly startTimeoutMs?: number
	/** Direct requirements in owning Plugin constructor parameter order. */
	readonly constructorRequires: readonly PluginDefinitionAddress[]
	/** Root plus reachable Part requirements, deduplicated for graph planning. */
	readonly requires: readonly PluginDefinitionAddress[]
	readonly optional: readonly PluginDefinitionAddress[]
	readonly attachments: readonly PluginDefinitionAddress[]
	/** All root/Part request sources, including optional requests shadowed by required ones. */
	readonly dependencyRequests: readonly PluginDependencyRequest[]
	readonly provides?: PluginDefinitionAddress
	readonly config?: PluginConfigDefinition
	readonly parts: PluginPartDefinitionTree
	readonly forkable: boolean
}>

export type ConcretePluginDefinitionCandidate = Readonly<{
	readonly implementation: PluginConstructor
	readonly declaration: ConcretePluginDefinitionDeclaration
}>

const factsByConstructor = new WeakMap<PluginToken, PluginDefinitionFacts>()
const addressByConstructor = new WeakMap<PluginToken, PluginAddressProjection>()
const configByConstructor = new WeakMap<PluginConstructor, PartConfigDeclaration>()
const consumedCandidates = new WeakSet<PluginConstructor>()
const candidateByImplementation = new WeakMap<
	PluginConstructor,
	ConcretePluginDefinitionCandidate
>()

/** @internal Route discovery remains true after ingestion drops mutable decorator staging. */
export function checkPluginDecorator(ctor: Function): boolean {
	return (
		getPluginMarker(ctor) !== undefined || candidateByImplementation.has(ctor as PluginConstructor)
	)
}

function nonEmpty(value: unknown, label: string): string {
	if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
		invalidPluginDeclaration(
			`[pluxel/core] ${label} must be a non-empty string without surrounding whitespace`,
		)
	}
	return value
}

function parseAddress(value: unknown, label: string): PluginDefinitionAddress {
	try {
		return parsePluginDefinitionAddress(value)
	} catch (cause) {
		invalidPluginDeclaration(`[pluxel/core] ${label} is invalid`, { cause })
	}
}

function normalizeAddresses(input: unknown, label: string): readonly PluginDefinitionAddress[] {
	if (input === undefined) return Object.freeze([])
	if (!Array.isArray(input)) {
		invalidPluginDeclaration(`[pluxel/core] ${label} must be an array`)
	}
	const addresses = input.map((address, index) => parseAddress(address, `${label}[${index}]`))
	assertUniqueAddresses(addresses, label)
	return Object.freeze(addresses)
}

function assertUniqueAddresses(addresses: readonly PluginDefinitionAddress[], label: string): void {
	const seen = new Set<string>()
	for (let index = 0; index < addresses.length; index++) {
		const key = pluginDefinitionIndexKey(addresses[index]!)
		if (seen.has(key)) {
			invalidPluginDeclaration(
				`[pluxel/core] ${label} contains a duplicate definition at index ${index}`,
			)
		}
		seen.add(key)
	}
}

/** @internal Build-generated Plugin declaration facts. */
export function __setPluginDefinition(
	ctor: PluginToken,
	input: PluginDefinitionLoweringPayload,
): void {
	assertLoweringConstructor(ctor, 'Plugin definition target')
	if (consumedCandidates.has(ctor as PluginConstructor)) {
		invalidPluginDeclaration(
			'[pluxel/core] Plugin definition facts cannot change after candidate ingestion',
		)
	}
	const payload = parsePluginLoweringPayload(input, 'Plugin definition', [
		'kind',
		'definition',
		'constructorRequires',
		'optional',
		'attachments',
		'provides',
		'forkable',
	])
	if (payload.kind !== 'plugin' && payload.kind !== 'abstract') {
		invalidPluginDeclaration('[pluxel/core] Plugin definition kind must be plugin or abstract')
	}
	if (payload.forkable !== undefined && payload.forkable !== true) {
		invalidPluginDeclaration('[pluxel/core] Plugin definition forkable must be the literal true')
	}
	const constructorRequires = normalizeAddresses(
		payload.constructorRequires,
		'Plugin constructor required definition facts',
	)
	const optional = normalizeAddresses(payload.optional, 'Plugin optional definition facts')
	const attachments = normalizeAddresses(payload.attachments, 'Plugin attachment target facts')
	const facts: PluginDefinitionFacts = Object.freeze({
		kind: payload.kind,
		definition: parseAddress(payload.definition, 'Plugin definition address'),
		constructorRequires,
		optional,
		attachments,
		...(payload.provides === undefined
			? {}
			: { provides: parseAddress(payload.provides, 'Plugin provider definition address') }),
		forkable: payload.forkable === true,
	})
	if (facts.kind === 'abstract') {
		if (
			facts.constructorRequires.length > 0 ||
			facts.optional.length > 0 ||
			facts.attachments.length > 0 ||
			facts.provides ||
			facts.forkable
		) {
			invalidPluginDeclaration(
				'[pluxel/core] Abstract Plugin declaration cannot contain edges or forkable',
			)
		}
		if (Object.hasOwn(ctor, PLUXEL_SPEC)) {
			invalidPluginDeclaration(
				'[pluxel/core] Abstract Plugin declaration cannot declare static [PLUXEL_SPEC]',
			)
		}
	}
	if (factsByConstructor.has(ctor)) {
		invalidPluginDeclaration('[pluxel/core] Plugin constructor already has declaration facts')
	}
	factsByConstructor.set(ctor, facts)
	addressByConstructor.set(
		ctor,
		facts.kind === 'plugin'
			? Object.freeze({
					kind: facts.kind,
					definition: facts.definition,
					defaultNode: canonicalDefaultNodeAddress(facts.definition),
					forkable: facts.forkable,
				})
			: Object.freeze({ kind: facts.kind, definition: facts.definition }),
	)
}

/** @internal Build-generated Plugin config declaration. */
export function __setPluginConfig(
	ctor: PluginConstructor,
	input: PluginConfigLoweringPayload,
): void {
	assertLoweringConstructor(ctor, 'Plugin config target')
	if (consumedCandidates.has(ctor)) {
		invalidPluginDeclaration(
			'[pluxel/core] Plugin config facts cannot change after candidate ingestion',
		)
	}
	const payload = parsePluginLoweringPayload(input, 'Plugin config', [
		'fieldName',
		'schema',
		'source',
	])
	if (configByConstructor.has(ctor)) {
		invalidPluginDeclaration('[pluxel/core] A Plugin may declare one object config schema')
	}
	const fieldName = nonEmpty(payload.fieldName, 'Plugin config field name')
	if (!isStandardSchemaV1(payload.schema)) {
		invalidPluginDeclaration('[pluxel/core] Plugin config must implement Standard Schema v1')
	}
	assertConfigSecretPlacement(payload.schema)
	const source = payload.source
	if (source !== undefined && typeof source !== 'string') {
		invalidPluginDeclaration('[pluxel/core] Plugin config source must be a string')
	}
	configByConstructor.set(
		ctor,
		Object.freeze({
			fieldName,
			schema: payload.schema,
			...(source === undefined ? {} : { source: source as string }),
		}),
	)
}

/**
 * Atomically seals all evaluation-time staging for one concrete implementation.
 * Repeated readers receive the same frozen candidate object; HMR evaluates a new constructor.
 */
export function consumePluginDefinitionCandidate(
	implementation: PluginConstructor,
): ConcretePluginDefinitionCandidate {
	assertLoweringConstructor(implementation, 'Plugin candidate implementation')
	const cached = candidateByImplementation.get(implementation)
	if (cached) return cached
	if (consumedCandidates.has(implementation)) {
		invalidPluginDeclaration('[pluxel/core] Plugin candidate ingestion previously failed')
	}
	consumedCandidates.add(implementation)
	const facts = factsByConstructor.get(implementation)
	if (!facts) {
		missingPluginDeclaration(
			`[pluxel/core] Plugin declaration was not lowered for ${implementation.name || '<anonymous>'}. Load Plugin source through the Pluxel Vite/Rolldown semantic pass.`,
		)
	}
	if (facts.kind !== 'plugin') {
		invalidPluginDeclaration(
			`[pluxel/core] ${implementation.name || '<anonymous>'} is an abstract Plugin token, not a concrete implementation`,
		)
	}
	const marker = consumePluginMarker(implementation)
	if (!marker) {
		invalidPluginDeclaration(
			`[pluxel/core] Concrete Plugin ${implementation.name || '<anonymous>'} is missing @Plugin`,
		)
	}
	validateProviderMarker(marker.providerClass, facts.provides)
	const parts = consumePluginPartDefinitionTree(implementation)
	const rootConfig = configByConstructor.get(implementation)
	validatePluxelSpecTree(implementation, {
		forkable: facts.forkable,
		config: rootConfig,
		parts,
		isPart: false,
	})
	const requires = mergeRequiredDefinitions(
		facts.constructorRequires,
		collectPartTargets(parts, 'requires'),
	)
	const optional = mergeOptionalDefinitions(
		facts.optional,
		collectPartTargets(parts, 'optional'),
		requires,
	)
	const attachments = mergeRequiredDefinitions(
		facts.attachments,
		collectPartTargets(parts, 'attachments'),
	)
	const dependencyRequests = collectDependencyRequests(facts, parts)
	const config = createPluginConfigDefinition(rootConfig, parts)
	const declaration: ConcretePluginDefinitionDeclaration = Object.freeze({
		address: facts.definition,
		displayName: marker.options.displayName ?? facts.definition.exportName,
		...(marker.options.startTimeoutMs === undefined
			? {}
			: { startTimeoutMs: marker.options.startTimeoutMs }),
		constructorRequires: facts.constructorRequires,
		requires,
		optional,
		attachments,
		dependencyRequests,
		...(facts.provides === undefined ? {} : { provides: facts.provides }),
		...(config === undefined ? {} : { config }),
		parts,
		forkable: facts.forkable,
	})
	factsByConstructor.delete(implementation)
	configByConstructor.delete(implementation)
	const candidate = Object.freeze({ implementation, declaration })
	candidateByImplementation.set(implementation, candidate)
	return candidate
}

function validateProviderMarker(
	providerClass: PluginToken | undefined,
	provides: PluginDefinitionAddress | undefined,
): void {
	if (providerClass === undefined && provides === undefined) return
	if (providerClass === undefined || provides === undefined) {
		invalidPluginDeclaration(
			'[pluxel/core] @Plugin provider marker and lowered provides fact disagree',
		)
	}
	const provider = addressByConstructor.get(providerClass)
	if (!provider || provider.kind !== 'abstract') {
		invalidPluginDeclaration(
			'[pluxel/core] @Plugin provider target is missing an abstract lowered declaration',
		)
	}
	if (pluginDefinitionIndexKey(provider.definition) !== pluginDefinitionIndexKey(provides)) {
		invalidPluginDeclaration(
			'[pluxel/core] @Plugin provider marker and lowered provides address disagree',
		)
	}
}

function validatePluxelSpecTree(
	ctor: Function,
	expected: {
		readonly forkable: boolean
		readonly config: PartConfigDeclaration | undefined
		readonly parts: PluginPartDefinitionTree
		readonly isPart: boolean
	},
): void {
	const name = ctor.name || '<anonymous>'
	const hasSpec = Object.hasOwn(ctor, PLUXEL_SPEC)
	const rawSpec = hasSpec
		? (ctor as unknown as Record<PropertyKey, unknown>)[PLUXEL_SPEC]
		: undefined
	const configuredParts = expected.parts.filter(
		(part) => part.config !== undefined || configPartKeys(part.parts) !== NO_CONFIG_PARTS,
	)
	if (!hasSpec || rawSpec === undefined) {
		if (expected.forkable) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name} lowered as forkable but is missing static readonly [PLUXEL_SPEC]`,
			)
		}
		if (expected.config !== undefined) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name} declares this.$use.config() but is missing static readonly [PLUXEL_SPEC]`,
			)
		}
		if (configuredParts.length > 0) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name} mounts configured PluginPart fields (${configuredParts.map((part) => part.fieldName).join(', ')}) but is missing static readonly [PLUXEL_SPEC]`,
			)
		}
		for (const part of expected.parts) {
			validatePluxelSpecTree(part.Part, {
				forkable: false,
				config: part.config,
				parts: part.parts,
				isPart: true,
			})
		}
		return
	}
	if (
		!rawSpec ||
		typeof rawSpec !== 'object' ||
		Array.isArray(rawSpec) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(rawSpec))
	) {
		invalidPluginDeclaration(`[pluxel/core] ${name}[PLUXEL_SPEC] must be a plain object`)
	}
	const spec = rawSpec as Record<string, unknown>
	const allowedKeys = expected.isPart ? ['config', 'parts'] : ['forkable', 'config', 'parts']
	for (const key of Reflect.ownKeys(spec)) {
		if (typeof key !== 'string' || !allowedKeys.includes(key)) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name}[PLUXEL_SPEC] has unsupported field ${String(key)}`,
			)
		}
	}
	if (spec.forkable !== undefined && spec.forkable !== true) {
		invalidPluginDeclaration(`[pluxel/core] ${name}[PLUXEL_SPEC].forkable must be the literal true`)
	}
	if ((spec.forkable === true) !== expected.forkable) {
		invalidPluginDeclaration(
			`[pluxel/core] ${name}[PLUXEL_SPEC].forkable disagrees with lowered declaration`,
		)
	}
	if (expected.config !== undefined) {
		if (!Object.is(spec.config, expected.config.schema)) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name}[PLUXEL_SPEC].config must match this.$use.config() schema`,
			)
		}
	} else if (spec.config !== undefined) {
		invalidPluginDeclaration(
			`[pluxel/core] ${name}[PLUXEL_SPEC].config is declared without this.$use.config()`,
		)
	}
	if (configuredParts.length === 0) {
		if (spec.parts !== undefined) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name}[PLUXEL_SPEC].parts is declared without configured PluginPart fields`,
			)
		}
	} else {
		const rawParts = spec.parts
		if (
			!rawParts ||
			typeof rawParts !== 'object' ||
			Array.isArray(rawParts) ||
			![Object.prototype, null].includes(Object.getPrototypeOf(rawParts))
		) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name}[PLUXEL_SPEC].parts must map configured PluginPart fields`,
			)
		}
		const declaredParts = rawParts as Record<string, unknown>
		const declaredKeys = Object.keys(declaredParts)
		if (declaredKeys.length !== configuredParts.length) {
			invalidPluginDeclaration(
				`[pluxel/core] ${name}[PLUXEL_SPEC].parts keys disagree with lowered configured PluginPart fields`,
			)
		}
		for (const part of configuredParts) {
			if (
				!Object.hasOwn(declaredParts, part.fieldName) ||
				!Object.is(declaredParts[part.fieldName], part.Part)
			) {
				invalidPluginDeclaration(
					`[pluxel/core] ${name}[PLUXEL_SPEC].parts.${part.fieldName} disagrees with lowered PluginPart class`,
				)
			}
		}
	}
	for (const part of expected.parts) {
		validatePluxelSpecTree(part.Part, {
			forkable: false,
			config: part.config,
			parts: part.parts,
			isPart: true,
		})
	}
}

/** Private canonical projection for author methods and Core graph lookups; no node is materialized. */
export function pluginDefinitionAddressOf(ctor: PluginToken): PluginDefinitionAddress {
	const facts = addressByConstructor.get(ctor)
	if (!facts) {
		missingPluginDeclaration(
			`[pluxel/core] Plugin declaration was not lowered for ${ctor.name || '<anonymous>'}`,
		)
	}
	return facts.definition
}

/** Resolve a lowered concrete implementation to its pure canonical default node address. */
export function pluginDefaultNodeAddressOf(ctor: PluginToken): PluginDefaultNodeAddress {
	const facts = addressByConstructor.get(ctor)
	if (!facts) {
		missingPluginDeclaration(
			`[pluxel/core] Plugin declaration was not lowered for ${ctor.name || '<anonymous>'}`,
		)
	}
	if (facts.kind !== 'plugin') {
		invalidPluginDeclaration('[pluxel/core] Abstract Plugin tokens do not have node addresses')
	}
	return facts.defaultNode
}

/** Create an immutable fork target carrying constructor evidence for a forkable concrete Plugin. */
export function pluginSourceForkOf<P extends PluginConstructor>(
	ctor: P,
	forkId: string,
): PluginSourceForkTarget<P> {
	const facts = addressByConstructor.get(ctor)
	if (!facts) {
		missingPluginDeclaration(
			`[pluxel/core] Plugin declaration was not lowered for ${ctor.name || '<anonymous>'}`,
		)
	}
	if (facts.kind !== 'plugin') {
		invalidPluginDeclaration('[pluxel/core] Abstract Plugin tokens do not allow fork targets')
	}
	if (!facts.forkable) {
		throw new TypeError(
			`[pluxel/core] Plugin ${ctor.name || facts.definition.exportName} does not declare forkable: true in [PLUXEL_SPEC]`,
		)
	}
	return createPluginSourceForkTarget(ctor, facts.definition, forkId)
}

function mergeOptionalDefinitions(
	direct: readonly PluginDefinitionAddress[],
	parts: readonly PluginDefinitionAddress[],
	required: readonly PluginDefinitionAddress[],
): readonly PluginDefinitionAddress[] {
	const out: PluginDefinitionAddress[] = []
	const seen = new Set(required.map(pluginDefinitionIndexKey))
	for (const address of [...direct, ...parts]) {
		const key = pluginDefinitionIndexKey(address)
		if (seen.has(key)) continue
		seen.add(key)
		out.push(address)
	}
	return Object.freeze(out)
}

function mergeRequiredDefinitions(
	direct: readonly PluginDefinitionAddress[],
	parts: readonly PluginDefinitionAddress[],
): readonly PluginDefinitionAddress[] {
	const out: PluginDefinitionAddress[] = []
	const seen = new Set<string>()
	for (const address of [...direct, ...parts]) {
		const key = pluginDefinitionIndexKey(address)
		if (seen.has(key)) continue
		seen.add(key)
		out.push(address)
	}
	return Object.freeze(out)
}

function collectPartTargets(
	tree: PluginPartDefinitionTree,
	kind: 'requires' | 'optional' | 'attachments',
): PluginDefinitionAddress[] {
	const out: PluginDefinitionAddress[] = []
	const visit = (nodes: PluginPartDefinitionTree) => {
		for (const node of nodes) {
			out.push(...node[kind])
			visit(node.parts)
		}
	}
	visit(tree)
	return out
}

function collectDependencyRequests(
	facts: PluginDefinitionFacts,
	tree: PluginPartDefinitionTree,
): readonly PluginDependencyRequest[] {
	const requests: PluginDependencyRequest[] = []
	const rootPath = Object.freeze([]) as readonly string[]
	const add = (
		definitions: readonly PluginDefinitionAddress[],
		mode: PluginDependencyRequest['mode'],
		partPath: readonly string[],
	) => {
		for (const definition of definitions) {
			requests.push(Object.freeze({ definition, mode, partPath }))
		}
	}
	add(facts.constructorRequires, 'required', rootPath)
	add(facts.optional, 'optional', rootPath)
	const visit = (nodes: PluginPartDefinitionTree, parentPath: readonly string[]) => {
		for (const node of nodes) {
			const partPath = Object.freeze([...parentPath, node.fieldName])
			add(node.requires, 'required', partPath)
			add(node.optional, 'optional', partPath)
			visit(node.parts, partPath)
		}
	}
	visit(tree, rootPath)
	return Object.freeze(requests)
}

type ConfigNode = Readonly<{
	readonly path: readonly string[]
	readonly own?: PartConfigDeclaration
	readonly childKeys: Readonly<Record<string, true>>
	readonly children: readonly Readonly<{ readonly key: string; readonly node: ConfigNode }>[]
}>

function createPluginConfigDefinition(
	rootConfig: PartConfigDeclaration | undefined,
	parts: PluginPartDefinitionTree,
): PluginConfigDefinition | undefined {
	const root = buildConfigNode(EMPTY_PART_PATH, rootConfig, parts)
	if (!root) return undefined
	const declarations: Array<{ path: readonly string[]; declaration?: PartConfigDeclaration }> = []
	const visit = (node: ConfigNode) => {
		if (node.path.length > 0) {
			declarations.push({
				path: node.path,
				...(node.own === undefined ? {} : { declaration: node.own }),
			})
		}
		for (const child of node.children) visit(child.node)
	}
	visit(root)
	const source = configNodeSource(root)
	const schema =
		root.children.length === 0 && root.own ? root.own.schema : createConfigTreeSchema(root)
	if (schema !== root.own?.schema) {
		registerConfigSecretMembers(schema, [
			...(root.own ? [{ path: [], schema: root.own.schema }] : []),
			...declarations.flatMap(({ path, declaration }) =>
				declaration ? [{ path, schema: declaration.schema }] : [],
			),
		])
	}
	return Object.freeze({
		fieldName: root.own?.fieldName ?? 'config',
		schema,
		...(source === undefined ? {} : { source }),
		...(root.own === undefined ? {} : { owner: root.own }),
		parts: Object.freeze(declarations.map((item) => Object.freeze(item))),
	})
}

function buildConfigNode(
	path: readonly string[],
	own: PartConfigDeclaration | undefined,
	parts: PluginPartDefinitionTree,
): ConfigNode | undefined {
	const children = parts
		.map((part) => {
			const childPath = Object.freeze([...path, part.fieldName])
			const node = buildConfigNode(childPath, part.config, part.parts)
			return node ? Object.freeze({ key: part.fieldName, node }) : undefined
		})
		.filter((value): value is Readonly<{ key: string; node: ConfigNode }> => value !== undefined)
	if (!own && children.length === 0) return undefined
	return Object.freeze({
		path,
		childKeys: configPartKeys(parts),
		...(own === undefined ? {} : { own }),
		children: Object.freeze(children),
	})
}

function configNodeSource(node: ConfigNode): string | undefined {
	if (node.own && node.own.source === undefined) return undefined
	const children: string[] = []
	for (const child of node.children) {
		const source = configNodeSource(child.node)
		if (source === undefined) return undefined
		children.push(`${JSON.stringify(child.key)}:v.optional(${source},{})`)
	}
	const childObject = children.length > 0 ? `v.object({${children.join(',')}})` : undefined
	if (node.own?.source && childObject) return `v.intersect([${node.own.source},${childObject}])`
	return node.own?.source ?? childObject
}

function createConfigTreeSchema(root: ConfigNode): StandardSchemaV1 {
	return Object.freeze({
		'~standard': Object.freeze({
			version: 1 as const,
			vendor: 'pluxel',
			validate: async (input: unknown) => await validateConfigNode(root, input),
		}),
	})
}

async function validateConfigNode(
	node: ConfigNode,
	input: unknown,
): Promise<StandardSchemaV1.Result<Record<string, unknown>>> {
	const candidate = input === undefined ? {} : input
	if (
		!candidate ||
		typeof candidate !== 'object' ||
		![Object.prototype, null].includes(Object.getPrototypeOf(candidate))
	) {
		return { issues: [{ message: 'Expected an object', path: node.path }] }
	}
	const record = candidate as Record<string, unknown>
	const output: Record<string, unknown> = {}
	const issues: StandardSchemaV1.Issue[] = []
	if (node.own) {
		const ownInput: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(record)) {
			if (!Object.hasOwn(node.childKeys, key)) ownInput[key] = value
		}
		try {
			const ownResult = await node.own.schema['~standard'].validate(ownInput)
			if (!('value' in ownResult) || ownResult.issues !== undefined) {
				for (const issue of ownResult.issues ?? []) {
					issues.push({ ...issue, path: [...node.path, ...(issue.path ?? [])] })
				}
			} else {
				Object.assign(output, immutableConfigRecord(ownResult.value as Record<string, unknown>))
			}
		} catch (error) {
			issues.push({
				message: error instanceof Error ? error.message : String(error),
				path: node.path,
			})
		}
	}
	for (const child of node.children) {
		if (Object.hasOwn(output, child.key)) {
			issues.push({
				message: `Config field conflicts with PluginPart ${child.key}`,
				path: [...node.path, child.key],
			})
			continue
		}
		const childResult = await validateConfigNode(child.node, record[child.key])
		if (!('value' in childResult) || childResult.issues !== undefined)
			issues.push(...(childResult.issues ?? []))
		else output[child.key] = childResult.value
	}
	return issues.length > 0 ? { issues: Object.freeze(issues) } : { value: Object.freeze(output) }
}

declare const PLUGIN_REF: unique symbol
const PLUGIN_REF_MARKER = Symbol.for('@pluxel/core/plugin-ref')

type PluginRefRecord = {
	readonly definition: PluginDefinitionAddress
	defaultNode?: PluginDefaultNodeAddress
}

const pluginRefRecords = new WeakMap<object, PluginRefRecord>()

function requirePluginRefRecord(value: unknown): PluginRefRecord {
	if (!value || typeof value !== 'object') {
		throw new TypeError('[pluxel/core] Invalid PluginRef')
	}
	const record = pluginRefRecords.get(value)
	if (record) return record
	if (Object.getOwnPropertyDescriptor(value, PLUGIN_REF_MARKER)) {
		throw new DetachedPluginTargetError()
	}
	throw new TypeError('[pluxel/core] Invalid PluginRef')
}

const pluginRefProto = Object.freeze({
	definitionAddress(this: object): PluginDefinitionAddress {
		return requirePluginRefRecord(this).definition
	},
	nodeAddress(this: object): PluginDefaultNodeAddress {
		const record = requirePluginRefRecord(this)
		return (record.defaultNode ??= canonicalDefaultNodeAddress(record.definition))
	},
	forkNodeAddress(this: object, forkId: string): PluginForkNodeAddress {
		return canonicalForkNodeAddress(requirePluginRefRecord(this).definition, forkId)
	},
})

/** Zero-load static Plugin identity (`import type` + `definePluginRef<T>()`). All `*Address()` projections return pure canonical addresses. */
export interface PluginRef<out T extends BasePlugin = BasePlugin> {
	readonly [PLUGIN_REF]: () => T
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
	forkNodeAddress(forkId: string): PluginForkNodeAddress
}

/** Declare a private module-level const. Use a local Plugin class or a direct named type import. */
export function definePluginRef<T extends BasePlugin>(): PluginRef<T> {
	throw new PluginLoweringError(
		'plugin_declaration_missing',
		'[pluxel/core] Plugin ref was not lowered. definePluginRef<T>() must be a non-exported module-level const processed by the Pluxel semantic pass.',
	)
}

/** @internal Build-generated PluginRef value. */
export function __definePluginRef<T extends BasePlugin>(
	input: PluginRefLoweringPayload,
): PluginRef<T> {
	const payload = parsePluginLoweringPayload(input, 'Plugin ref', ['definition'])
	const definition = parseAddress(payload.definition, 'Plugin ref definition')
	const ref = Object.create(pluginRefProto) as Record<PropertyKey, unknown>
	ref[PLUGIN_REF_MARKER] = Object.freeze({})
	Object.freeze(ref)
	pluginRefRecords.set(ref, { definition })
	return ref as unknown as PluginRef<T>
}

export function isPluginRef(value: unknown): value is PluginRef {
	if (!value || typeof value !== 'object') return false
	if (pluginRefRecords.has(value)) return true
	if (Object.getOwnPropertyDescriptor(value, PLUGIN_REF_MARKER)) {
		throw new DetachedPluginTargetError()
	}
	return false
}
