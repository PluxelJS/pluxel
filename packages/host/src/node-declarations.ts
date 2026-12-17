import { snapshotHostDocument, type HostDocumentOptions } from './document-storage'
import {
	DetachedPluginTargetError,
	formatPluginDefinitionReference,
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type CoreFacilitiesConfig,
	type PluginConstructor,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
	type PluginNodeTarget,
} from '@pluxel/core'
import {
	assertStartTimeoutMs,
	consumePluginDefinitionCandidate,
	resolveDefinitionTarget,
	resolveNodeTarget,
	type IsErasedPluginConstructor,
	type IsForkablePlugin,
	type PluginSpecConfigInput,
	type PreparedCoreFacilities,
} from '@pluxel/core/internal'
import { snapshotVaultInventory } from './vault-inventory'
import type { VaultMetadataScope, VaultMetadataScopeInput } from '@pluxel/core/vault'
import type {
	ConfigDeclarationInput,
	FileValueRef,
	HostConfigDeclaration,
	InputValueRef,
	JsonFileValueRef,
} from './input-refs'
import { snapshotNodeInputs, type NodeInputs } from './input-bindings'
import {
	assertDataObject,
	snapshotHostConfig,
	type HostConfigOptions,
	type ResolvedHostConfigOptions,
} from './config-records'
import { parseHostInputMode, type HostInputMode } from './input-mode'
import type { HostService } from './services'
import type { HostApplication } from './host'
import type {
	HostAutoStartChoice,
	HostDependencyOverrideChoice,
	HostForkChoice,
	HostNodePolicyMode,
	HostPolicyOptions,
} from './policy'
import { snapshotHostPolicy, snapshotPolicyArray, type ResolvedHostPolicy } from './policy-input'

type FileLayer<AllowFile extends boolean> = AllowFile extends false ? never : JsonFileValueRef
type ConfigLayers<Declaration, AllowFile extends boolean> = [Declaration] extends [never]
	? never
	: Declaration | FileLayer<AllowFile> | readonly (Declaration | FileLayer<AllowFile>)[]
type VaultInputRef<AllowFile extends boolean> = AllowFile extends false
	? Exclude<InputValueRef, FileValueRef>
	: InputValueRef

export type HostPluginNodeOptions<
	Declaration = HostConfigDeclaration,
	AllowFile extends boolean = boolean,
> = Readonly<{
	autoStart?: boolean
	config?: ConfigLayers<Declaration, AllowFile>
	configMode?: HostInputMode
	policyMode?: HostInputMode
	startTimeoutMs?: number
	vault?: Readonly<Record<string, VaultInputRef<AllowFile>>>
	dependencyOverrides?: readonly Readonly<{
		token: PluginDefinitionTarget
		provider: PluginNodeTarget | null
	}>[]
}>

type HostPluginForkOptions<Node> = Omit<Node, 'autoStart' | 'dependencyOverrides'> &
	(
		| (Pick<HostPluginNodeOptions, 'autoStart' | 'dependencyOverrides'> &
				Readonly<{ deploy?: true }>)
		| Readonly<{ deploy: boolean; autoStart?: false; dependencyOverrides?: never }>
	)
type WithForks<Node, Forkable extends boolean = boolean> = Node &
	([Forkable] extends [false]
		? Readonly<{ forks?: never }>
		: Readonly<{ forks?: Readonly<Record<string, HostPluginForkOptions<Node>>> }>)

type PluginNodeOptionsFor<P extends PluginConstructor, AllowFile extends boolean> = WithForks<
	HostPluginNodeOptions<
		IsErasedPluginConstructor<P> extends true
			? HostConfigDeclaration<AllowFile>
			: ConfigDeclarationInput<PluginSpecConfigInput<P>, AllowFile>,
		AllowFile
	>,
	IsForkablePlugin<P>
>
export type PortablePluginNodeOptionsFor<P extends PluginConstructor> = PluginNodeOptionsFor<
	P,
	false
>
export type HostPluginNodeOptionsFor<P extends PluginConstructor> = PluginNodeOptionsFor<P, true>

declare const PLUGIN_DECLARATION: unique symbol
declare const PLUGIN_USES_FILE: unique symbol
const declarations = new WeakSet<object>()
export type HostPluginDeclaration<
	P extends PluginConstructor = PluginConstructor,
	UsesFile extends boolean = boolean,
> = WithForks<HostPluginNodeOptions> &
	Readonly<{ plugin: P; [PLUGIN_DECLARATION]: true; [PLUGIN_USES_FILE]?: UsesFile }>

export function plugin<P extends PluginConstructor>(
	target: P,
	options?: PortablePluginNodeOptionsFor<NoInfer<P>>,
): HostPluginDeclaration<P, false>
export function plugin<P extends PluginConstructor>(
	target: P,
	options: HostPluginNodeOptionsFor<NoInfer<P>>,
): HostPluginDeclaration<P, true>
export function plugin<P extends PluginConstructor>(
	target: P,
	options?: object,
): HostPluginDeclaration<P> {
	if (typeof target !== 'function')
		throw new TypeError('[host] plugin() requires a Plugin constructor')
	if (options !== undefined) assertDataObject(options, 'plugin() options', ['forks', ...nodeFields])
	const declaration = Object.freeze({ ...options, plugin: target })
	declarations.add(declaration)
	return declaration as HostPluginDeclaration<P>
}

export type HostExternalPluginDeclaration<Node = HostPluginNodeOptions> = WithForks<Node> &
	Readonly<{ definition: PluginDefinitionTarget }>

export type HostDeclarations<AllowFile extends boolean = boolean> = Readonly<{
	name?: string
	document?: 'session' | HostDocumentOptions
	vaultInventory?: readonly VaultMetadataScopeInput[]
	plugins?: readonly HostPluginDeclaration<PluginConstructor, AllowFile>[]
	externalPlugins?: readonly HostExternalPluginDeclaration<
		HostPluginNodeOptions<HostConfigDeclaration<AllowFile>, AllowFile>
	>[]
	services?: readonly HostService[]
	coreConfig?: CoreFacilitiesConfig
	policy?: HostPolicyOptions
	config?: HostConfigOptions
}>

export type HostOptions<AllowFile extends boolean = boolean> = HostDeclarations<AllowFile> &
	Readonly<{
		env?: Readonly<Record<string, string | undefined>>
	}>

export type SnapshotCoreFacilities = (input?: CoreFacilitiesConfig) => PreparedCoreFacilities

export type ResolvedHostOptions = Readonly<{
	name?: string
	document?: 'session' | HostDocumentOptions
	vaultInventory?: readonly VaultMetadataScope[]
	plugins: readonly PluginConstructor[]
	declaredNodes: readonly PluginNodeAddress[]
	services?: readonly HostService[]
	coreConfig: PreparedCoreFacilities
	policy: ResolvedHostPolicy
	config: ResolvedHostConfigOptions
	nodeStartTimeoutMs: ReadonlyMap<string, number>
}>

export const HOST_DECLARATION_FIELDS = [
	'name',
	'document',
	'plugins',
	'externalPlugins',
	'vaultInventory',
	'services',
	'coreConfig',
	'policy',
	'config',
] as const
const lifecycleFields = ['prepare', 'acceptStartup', 'launch'] as const
const applicationFields = [...HOST_DECLARATION_FIELDS, ...lifecycleFields]
const managedFields = [...applicationFields, 'sources']

export function assertApplicationShape(
	input: unknown,
	driver: 'direct' | 'managed',
): asserts input is HostApplication {
	assertDataObject(input, 'Application', driver === 'managed' ? managedFields : applicationFields)
	for (const key of lifecycleFields)
		if (input[key] !== undefined && typeof input[key] !== 'function')
			throw new TypeError(`[host] Application ${key} must be a function`)
}

const nodeFields = [
	'autoStart',
	'config',
	'configMode',
	'policyMode',
	'startTimeoutMs',
	'vault',
	'dependencyOverrides',
] as const

/** Both application drivers and portable Hosts interpret the same code declarations. */
export function snapshotHostDeclarations(input: HostDeclarations): {
	options: Omit<ResolvedHostOptions, 'coreConfig'>
	bindings: readonly NodeInputs[]
} {
	if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim()))
		throw new TypeError('[host] name must be a non-empty string')
	const plugins: PluginConstructor[] = []
	const declaredNodes: PluginNodeAddress[] = []
	const definitions = new Map<string, string>()
	const autoStart: HostAutoStartChoice[] = []
	const forks: HostForkChoice[] = []
	const dependencyOverrides: HostDependencyOverrideChoice[] = []
	const nodeModes: HostNodePolicyMode[] = []
	const records: ResolvedHostConfigOptions['records'][number][] = []
	const nodeStartTimeoutMs = new Map<string, number>()
	const bindings: NodeInputs[] = []

	const addNode = (
		owner: PluginNodeAddress,
		declaration: HostPluginNodeOptions,
		label: string,
		config: HostPluginNodeOptions['config'],
	) => {
		declaredNodes.push(owner)
		if (declaration.autoStart !== undefined) {
			if (typeof declaration.autoStart !== 'boolean')
				throw new TypeError(`[host] ${label}.autoStart must be a boolean`)
			autoStart.push({ node: owner, autoStart: declaration.autoStart })
		}
		if (declaration.configMode !== undefined) records.push({ owner, mode: declaration.configMode })
		if (config !== undefined || declaration.vault !== undefined) {
			bindings.push(snapshotNodeInputs(owner, config, declaration.vault))
		}
		if (declaration.policyMode !== undefined) {
			nodeModes.push(
				Object.freeze({
					node: owner,
					mode: parseHostInputMode(declaration.policyMode, `${label}.policyMode`),
				}),
			)
		}
		if (declaration.startTimeoutMs !== undefined) {
			assertStartTimeoutMs(declaration.startTimeoutMs, `[host] ${label}.startTimeoutMs`)
			nodeStartTimeoutMs.set(pluginNodeIndexKey(owner), declaration.startTimeoutMs)
		}
		for (const entry of optionalArray(
			declaration.dependencyOverrides,
			`${label}.dependencyOverrides`,
		)) {
			assertDataObject(entry, `${label}.dependencyOverrides entry`, ['token', 'provider'])
			let token: PluginDefinitionAddress
			try {
				token = resolveDefinitionTarget(entry.token)
			} catch (cause) {
				if (cause instanceof DetachedPluginTargetError) throw cause
				throw new TypeError(
					`[host] ${label}.dependencyOverrides.token must be a Plugin definition target`,
					{ cause },
				)
			}
			let provider: PluginNodeAddress | null
			if (entry.provider === null) {
				provider = null
			} else {
				try {
					provider = resolveNodeTarget(entry.provider).address
				} catch (cause) {
					if (cause instanceof DetachedPluginTargetError) throw cause
					throw new TypeError(
						`[host] ${label}.dependencyOverrides.provider must be a Plugin node target or null`,
						{ cause },
					)
				}
			}
			dependencyOverrides.push({ consumer: owner, token, provider })
		}
	}

	const addDeclaration = (
		definition: PluginDefinitionAddress,
		entry: WithForks<HostPluginNodeOptions>,
		label: string,
	) => {
		const key = pluginDefinitionIndexKey(definition)
		const previous = definitions.get(key)
		if (previous !== undefined)
			throw new TypeError(
				`[host] ${label} duplicates ${previous} for ${formatPluginDefinitionReference(definition)}`,
			)
		definitions.set(key, label)
		addNode(parsePluginNodeAddress({ definition, variant: 'default' }), entry, label, entry.config)
		if (entry.forks === undefined) return
		assertDataObject(entry.forks, `${label}.forks`)
		for (const [forkId, fork] of Object.entries(entry.forks)) {
			const forkLabel = `${label}.forks[${JSON.stringify(forkId)}]`
			assertDataObject(fork, forkLabel, [...nodeFields, 'deploy'])
			if (fork.deploy !== undefined && typeof fork.deploy !== 'boolean')
				throw new TypeError(`[host] ${forkLabel}.deploy must be a boolean`)
			const node: HostPluginNodeOptions = fork
			if (
				fork.deploy === false &&
				(node.autoStart === true || node.dependencyOverrides !== undefined)
			)
				throw new TypeError(
					`[host] ${forkLabel} with deploy: false cannot enable autoStart or declare dependencyOverrides`,
				)
			const owner = parsePluginNodeAddress({
				definition,
				variant: 'fork',
				forkId,
			}) as PluginForkNodeAddress
			if (fork.deploy !== false) forks.push({ node: owner, deploy: true })
			addNode(owner, fork, forkLabel, fork.config)
		}
	}

	for (const [index, entry] of optionalArray(input.plugins, 'plugins').entries()) {
		const label = `plugins[${index}]`
		if (!declarations.has(entry))
			throw new TypeError(`[host] ${label} must be created with plugin()`)
		const ctor = entry.plugin
		if (typeof ctor !== 'function')
			throw new TypeError(`[host] ${label}.plugin must be a Plugin constructor`)
		const { declaration } = consumePluginDefinitionCandidate(ctor)
		addDeclaration(declaration.address, entry, label)
		if (!declaration.forkable && entry.forks !== undefined && Object.keys(entry.forks).length > 0)
			throw new TypeError(`[host] ${label}.forks requires a forkable Plugin`)
		plugins.push(ctor)
	}
	for (const [index, entry] of optionalArray(input.externalPlugins, 'externalPlugins').entries()) {
		const label = `externalPlugins[${index}]`
		assertDataObject(entry, label, ['definition', 'forks', ...nodeFields])
		let definition: PluginDefinitionAddress
		try {
			definition = resolveDefinitionTarget(entry.definition)
		} catch (cause) {
			if (cause instanceof DetachedPluginTargetError) throw cause
			throw new TypeError(`[host] ${label}.definition must be a Plugin definition target`, {
				cause,
			})
		}
		addDeclaration(definition, entry, label)
	}
	return {
		options: Object.freeze({
			name: input.name,
			document: snapshotHostDocument(input.document, 'document'),
			vaultInventory: snapshotVaultInventory(input.vaultInventory),
			plugins: Object.freeze(plugins),
			declaredNodes: Object.freeze(declaredNodes),
			services:
				input.services === undefined ? undefined : snapshotPolicyArray(input.services, 'services'),
			config: snapshotHostConfig(input.config, records),
			policy: snapshotHostPolicy(
				input.policy,
				{ autoStart, forks, dependencyOverrides },
				nodeModes,
			),
			nodeStartTimeoutMs,
		}),
		bindings: Object.freeze(bindings),
	}
}

function optionalArray<T>(value: readonly T[] | undefined, label: string): readonly T[] {
	return value === undefined ? [] : snapshotPolicyArray(value, label)
}
