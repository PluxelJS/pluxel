import { snapshotHostDocument, type HostDocumentOptions } from './document-storage'
import {
	DetachedPluginTargetError,
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	parsePluginNodeAddress,
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type CoreFacilitiesConfig,
	type HostRuntime,
	type PluginConstructor,
	type PluginDefaultNodeTarget,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
	type PluginFork,
	type PluginForkNodeAddress,
	type PluginForkNodeTarget,
	type PluginNodeAddress,
	type PluginNodeTarget,
	type PrebuildEntry,
} from '@pluxel/core'
import {
	assertPluginCategory,
	assertStartTimeoutMs,
	consumePluginDefinitionCandidate,
	isPluginFork,
	resolveDefinitionTarget,
	resolveNodeTarget,
	snapshotPrebuildEntries,
	type IsErasedPluginConstructor,
	type PluginSpecConfigInput,
	type PrebuildRawSource,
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
import {
	HostPolicyInputError,
	snapshotHostPolicy,
	snapshotPolicyArray,
	type ResolvedHostPolicy,
} from './policy-input'

type FileLayer<AllowFile extends boolean> = AllowFile extends false ? never : JsonFileValueRef
type ConfigLayers<Declaration, AllowFile extends boolean> = [Declaration] extends [never]
	? never
	: Declaration | FileLayer<AllowFile> | readonly (Declaration | FileLayer<AllowFile>)[]
type VaultInputRef<AllowFile extends boolean> = AllowFile extends false
	? Exclude<InputValueRef, FileValueRef>
	: InputValueRef

export type HostPluginTarget = PluginConstructor | PluginFork

export type HostPluginNodeOptions<
	Declaration = HostConfigDeclaration,
	AllowFile extends boolean = boolean,
> = Readonly<{
	autoStart?: boolean
	category?: string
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

export type HostPluginForkOptions<
	Declaration = HostConfigDeclaration,
	AllowFile extends boolean = boolean,
> =
	| (HostPluginNodeOptions<Declaration, AllowFile> & Readonly<{ deploy?: true }>)
	| (Omit<HostPluginNodeOptions<Declaration, AllowFile>, 'autoStart' | 'dependencyOverrides'> &
			Readonly<{ deploy: false; autoStart?: false; dependencyOverrides?: undefined }>)

type ConfigDeclarationFor<P extends PluginConstructor, AllowFile extends boolean> =
	IsErasedPluginConstructor<P> extends true
		? HostConfigDeclaration<AllowFile>
		: ConfigDeclarationInput<PluginSpecConfigInput<P>, AllowFile>

type PluginTargetOptionsFor<T extends HostPluginTarget, AllowFile extends boolean> =
	T extends PluginFork<infer P>
		? HostPluginForkOptions<ConfigDeclarationFor<P, AllowFile>, AllowFile>
		: T extends PluginConstructor
			? HostPluginNodeOptions<ConfigDeclarationFor<T, AllowFile>, AllowFile>
			: never

export type PortablePluginNodeOptionsFor<T extends HostPluginTarget> = PluginTargetOptionsFor<
	T,
	false
>
export type HostPluginNodeOptionsFor<T extends HostPluginTarget> = PluginTargetOptionsFor<T, true>

declare const PLUGIN_DECLARATION: unique symbol
declare const PLUGIN_USES_FILE: unique symbol
const declarations = new WeakSet<object>()
export type HostPluginDeclaration<
	T extends HostPluginTarget = HostPluginTarget,
	UsesFile extends boolean = boolean,
> = (T extends PluginFork ? HostPluginForkOptions : HostPluginNodeOptions) &
	Readonly<{ plugin: T; [PLUGIN_DECLARATION]: true; [PLUGIN_USES_FILE]?: UsesFile }>

export type HostPluginEntry<AllowFile extends boolean = boolean> =
	| PluginConstructor
	| PluginFork
	| HostPluginDeclaration<HostPluginTarget, AllowFile>

export type HostExternalPluginEntry<AllowFile extends boolean = boolean> =
	| (HostPluginNodeOptions<HostConfigDeclaration<AllowFile>, AllowFile> &
			Readonly<{ target: PluginDefaultNodeTarget; deploy?: undefined }>)
	| (HostPluginForkOptions<HostConfigDeclaration<AllowFile>, AllowFile> &
			Readonly<{ target: PluginForkNodeTarget }>)

export function plugin<T extends HostPluginTarget>(
	target: T,
	options?: PortablePluginNodeOptionsFor<NoInfer<T>>,
): HostPluginDeclaration<T, false>
export function plugin<T extends HostPluginTarget>(
	target: T,
	options: HostPluginNodeOptionsFor<NoInfer<T>>,
): HostPluginDeclaration<T, true>
export function plugin<T extends HostPluginTarget>(
	target: T,
	options?: object,
): HostPluginDeclaration<T> {
	const isFork = isPluginFork(target)
	if (typeof target !== 'function' && !isFork)
		throw new TypeError('[host] plugin() requires a Plugin constructor or Plugin.fork(id) target')
	if (options !== undefined)
		assertDataObject(options, 'plugin() options', isFork ? forkNodeFields : nodeFields)
	const declaration = Object.freeze({ ...options, plugin: target })
	declarations.add(declaration)
	return declaration as HostPluginDeclaration<T>
}

export type HostDeclarations<AllowFile extends boolean = boolean> = Readonly<{
	name?: string
	document?: 'session' | HostDocumentOptions
	vaultInventory?: readonly VaultMetadataScopeInput[]
	plugins?: readonly HostPluginEntry<AllowFile>[]
	externalPlugins?: readonly HostExternalPluginEntry<AllowFile>[]
	services?: readonly HostService[]
	prebuild?: readonly PrebuildEntry[]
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
	runtime?: HostRuntime
	document?: 'session' | HostDocumentOptions
	vaultInventory?: readonly VaultMetadataScope[]
	plugins: readonly PluginConstructor[]
	declaredNodes: readonly PluginNodeAddress[]
	services?: readonly HostService[]
	prebuild?: readonly PrebuildEntry[]
	rawPrebuild?: PrebuildRawSource
	coreConfig: PreparedCoreFacilities
	policy: ResolvedHostPolicy
	config: ResolvedHostConfigOptions
	nodeStartTimeoutMs: ReadonlyMap<string, number>
	definitionCategories: ReadonlyMap<string, string>
}>

export const HOST_DECLARATION_FIELDS = [
	'name',
	'document',
	'plugins',
	'externalPlugins',
	'vaultInventory',
	'services',
	'prebuild',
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
	'category',
	'config',
	'configMode',
	'policyMode',
	'startTimeoutMs',
	'vault',
	'dependencyOverrides',
] as const
const forkNodeFields = [...nodeFields, 'deploy'] as const

/** Both application drivers and portable Hosts interpret the same code declarations. */
export function snapshotHostDeclarations(input: HostDeclarations): {
	options: Omit<ResolvedHostOptions, 'coreConfig'>
	bindings: readonly NodeInputs[]
} {
	if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim()))
		throw new TypeError('[host] name must be a non-empty string')

	const defaultAutoStart = readDefaultAutoStart(input.policy)
	const plugins: PluginConstructor[] = []
	const declaredNodes: PluginNodeAddress[] = []
	const seenNodes = new Map<string, string>()
	const registeredDefaults = new Map<string, { ctor: PluginConstructor; label: string }>()
	const pluginForks: Array<{
		definition: PluginDefinitionAddress
		ctor: PluginConstructor
		label: string
	}> = []
	const autoStart: HostAutoStartChoice[] = []
	const forks: HostForkChoice[] = []
	const dependencyOverrides: HostDependencyOverrideChoice[] = []
	const nodeModes: HostNodePolicyMode[] = []
	const records: ResolvedHostConfigOptions['records'][number][] = []
	const nodeStartTimeoutMs = new Map<string, number>()
	const definitionCategories = new Map<string, string>()
	const bindings: NodeInputs[] = []

	const addNode = (
		owner: PluginNodeAddress,
		declaration: HostPluginNodeOptions | HostPluginForkOptions | undefined,
		label: string,
		allowDefaultAutoStart: boolean,
	) => {
		const key = pluginNodeIndexKey(owner)
		const previous = seenNodes.get(key)
		if (previous !== undefined)
			throw new TypeError(
				`[host] ${label} duplicates ${previous} for ${formatPluginNodeReference(owner)}`,
			)
		seenNodes.set(key, label)

		let deployed = true
		if (owner.variant === 'fork') {
			const deploy =
				declaration !== undefined && 'deploy' in declaration ? declaration.deploy : undefined
			if (deploy !== undefined && typeof deploy !== 'boolean')
				throw new TypeError(`[host] ${label}.deploy must be a boolean`)
			if (deploy === false) {
				deployed = false
				if (declaration?.autoStart === true || declaration?.dependencyOverrides !== undefined)
					throw new TypeError(
						`[host] ${label} with deploy: false cannot enable autoStart or declare dependencyOverrides`,
					)
			} else {
				forks.push({ node: owner as PluginForkNodeAddress, deploy: true })
			}
		}

		declaredNodes.push(owner)
		if (declaration?.autoStart !== undefined) {
			if (typeof declaration.autoStart !== 'boolean')
				throw new TypeError(`[host] ${label}.autoStart must be a boolean`)
			autoStart.push({ node: owner, autoStart: declaration.autoStart })
		} else if (allowDefaultAutoStart && defaultAutoStart && deployed) {
			autoStart.push({ node: owner, autoStart: true })
		}
		if (declaration === undefined) return

		if (declaration.configMode !== undefined) records.push({ owner, mode: declaration.configMode })
		if (declaration.config !== undefined || declaration.vault !== undefined) {
			bindings.push(snapshotNodeInputs(owner, declaration.config, declaration.vault))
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
			nodeStartTimeoutMs.set(key, declaration.startTimeoutMs)
		}
		if (declaration.category !== undefined) {
			assertPluginCategory(declaration.category, `[host] ${label}.category`)
			const definitionKey = pluginDefinitionIndexKey(owner.definition)
			const previousCategory = definitionCategories.get(definitionKey)
			if (previousCategory !== undefined && previousCategory !== declaration.category) {
				throw new TypeError(
					`[host] ${label}.category conflicts with an earlier category for ${formatPluginDefinitionReference(owner.definition)}`,
				)
			}
			definitionCategories.set(definitionKey, declaration.category)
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

	for (const [index, entry] of optionalArray(input.plugins, 'plugins').entries()) {
		const label = `plugins[${index}]`
		let target: HostPluginTarget
		let options: HostPluginNodeOptions | HostPluginForkOptions | undefined
		if (typeof entry === 'function') {
			target = entry
		} else if (isPluginFork(entry)) {
			target = entry
		} else if (entry !== null && typeof entry === 'object' && declarations.has(entry)) {
			target = entry.plugin
			options = entry
		} else {
			throw new TypeError(
				`[host] ${label} must be a Plugin constructor, Plugin.fork(id), or plugin() declaration`,
			)
		}

		if (typeof target === 'function') {
			const { declaration } = consumePluginDefinitionCandidate(target)
			const owner = parsePluginNodeAddress({
				definition: declaration.address,
				variant: 'default',
			})
			addNode(owner, options, label, true)
			registeredDefaults.set(pluginDefinitionIndexKey(declaration.address), { ctor: target, label })
			plugins.push(target)
		} else if (isPluginFork(target)) {
			const resolved = resolveNodeTarget(target)
			if (resolved.kind !== 'constructor' || resolved.address.variant !== 'fork')
				throw new TypeError(
					`[host] ${label} must be a Plugin constructor, Plugin.fork(id), or plugin() declaration`,
				)
			const { declaration } = consumePluginDefinitionCandidate(resolved.implementation)
			if (!declaration.forkable) throw new TypeError(`[host] ${label} requires a forkable Plugin`)
			addNode(resolved.address, options, label, true)
			pluginForks.push({
				definition: declaration.address,
				ctor: resolved.implementation,
				label,
			})
		} else {
			throw new TypeError(
				`[host] ${label}.plugin must be a Plugin constructor or Plugin.fork(id) target`,
			)
		}
	}

	for (const forkEntry of pluginForks) {
		const defaultEntry = registeredDefaults.get(pluginDefinitionIndexKey(forkEntry.definition))
		if (!defaultEntry) {
			throw new TypeError(
				`[host] ${forkEntry.label} requires default node ${formatPluginDefinitionReference(forkEntry.definition)} to be declared in plugins`,
			)
		}
		if (defaultEntry.ctor !== forkEntry.ctor) {
			throw new TypeError(
				`[host] ${forkEntry.label} does not match the constructor declared at ${defaultEntry.label}`,
			)
		}
	}

	for (const [index, entry] of optionalArray(input.externalPlugins, 'externalPlugins').entries()) {
		const label = `externalPlugins[${index}]`
		assertDataObject(entry, label, ['target', ...forkNodeFields])
		let owner: PluginNodeAddress
		try {
			owner = resolveNodeTarget(entry.target).address
		} catch (cause) {
			if (cause instanceof DetachedPluginTargetError) throw cause
			throw new TypeError(`[host] ${label}.target must be a Plugin node target`, {
				cause,
			})
		}
		if (owner.variant !== 'fork' && Object.hasOwn(entry, 'deploy')) {
			throw new TypeError(`[host] ${label}.deploy is only supported on fork targets`)
		}
		addNode(owner, entry, label, false)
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
			prebuild: snapshotPrebuildEntries(input.prebuild, '[host] prebuild'),
			config: snapshotHostConfig(input.config, records),
			policy: snapshotHostPolicy(
				input.policy,
				{ autoStart, forks, dependencyOverrides },
				nodeModes,
			),
			nodeStartTimeoutMs,
			definitionCategories,
		}),
		bindings: Object.freeze(bindings),
	}
}

function readDefaultAutoStart(policy: HostPolicyOptions | undefined): boolean {
	if (policy === undefined) return false
	if (
		!policy ||
		typeof policy !== 'object' ||
		Array.isArray(policy) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(policy))
	) {
		snapshotHostPolicy(policy)
	}
	const descriptor = Object.getOwnPropertyDescriptor(policy, 'defaultAutoStart')
	if (descriptor === undefined) return false
	if (!descriptor.enumerable || !('value' in descriptor)) {
		snapshotHostPolicy(policy)
	}
	if (descriptor.value !== undefined && typeof descriptor.value !== 'boolean') {
		throw new HostPolicyInputError('[host] policy.defaultAutoStart must be a boolean')
	}
	return descriptor.value === true
}

function optionalArray<T>(value: readonly T[] | undefined, label: string): readonly T[] {
	return value === undefined ? [] : snapshotPolicyArray(value, label)
}
