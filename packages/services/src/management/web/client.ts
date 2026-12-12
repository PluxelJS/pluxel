import { decodeConfigResult, encodeConfigMutation } from './config-wire'
import type {
	ConfigRevisionNotice,
	HostConfigState,
	HostPendingDeployment,
	HostPolicyPatch,
	HostPolicyResetTarget,
	RuntimeUpdateSnapshot,
} from '@pluxel/host'
import type {
	PluginControlFileChunk,
	PluginControlFileRequest,
	PluginControlManifestIndex,
	PluginControlManifestRequest,
} from '@pluxel/host/script-control'
import { cloneRuntimeUpdateSnapshot } from '@pluxel/host/internal/protocol'
import {
	type PluginConfigChange,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { type RpcStub } from 'capnweb'
import type {
	VaultListOptions,
	VaultMetadataScope,
	VaultProvisionChange,
	VaultUnlockOptions,
} from '@pluxel/core/vault'
import {
	type ConfigFieldMutation,
	type ManagedInputMutationOptions,
	type ForkMutationOptions,
	type ConfigPresentationOptions,
	type ConfigPresentationResult,
	type ConfigResult,
	type DeploymentReloadResult,
	type PolicyResult,
	type EnsureForkResult,
	type LoggingHandleApi,
	type OutboundHttpHandleApi,
	type PluginAutoStartBatchItem,
	type PluginConsumerRequirementsInspectionResult,
	type PluginControlBatchResult,
	type PluginDependencyGraphSnapshot,
	type PluginDependencyMutationResult,
	type PluginCatalogLayoutInput,
	type PluginCatalogLayoutMutationResult,
	type PluginCatalogSnapshot,
	type PluginLifecycleCommandBatchItem,
	type PluginProviderPolicyInspectionResult,
	type PluginStatusQueryResult,
	type RemoveForkResult,
	type RuntimeMeta,
} from './protocol'
import {
	type RuntimeLogFollowInput,
	type RuntimeLogRangeQuery,
	type RuntimeLogStreamsIndex,
	type RuntimeManagementTarget,
} from './management-target'
import { type LogRangeResult, type LogStreamMeta, type RuntimeLogEvent } from '@pluxel/core/logging'
import { VAULT_PROVISION_BYTES, type RuntimeSecurityClient } from './security'
import { ManagementPayloadLimitError, streamManagementBytes } from './session/transfer'
import {
	parseConfigPresentationResult,
	parsePolicyResult,
	parseConfigState,
	parseDeploymentReload,
	parsePendingDeployment,
	parseConfigRevisionNotice,
	parseEnsureForkResult,
	parseLogRangeResult,
	parseLogStreamMeta,
	parseOutboundHttpSaveResult,
	parseOutboundHttpSnapshot,
	parsePluginConsumerRequirementsInspectionResult,
	parsePluginControlBatchResult,
	parsePluginDependencyGraphSnapshot,
	parsePluginDependencyMutationResult,
	parsePluginCatalogLayoutMutationResult,
	parsePluginCatalogSnapshot,
	parsePluginLogPolicyMutationResult,
	parsePluginProviderPolicyInspectionResult,
	parsePluginStatusQueryResult,
	parseRemoveForkResult,
	parseRuntimeLogEvent,
	parseRuntimeLogStreamsIndex,
	parseSecurityAuditEvents,
	parseSecurityOverview,
	parseVaultMetadata,
	parseVaultScopeUsages,
	parseVaultAdminState,
	parseVaultKeyPair,
	parseVaultPublicKeyResult,
	parseVersionedPluginLogPolicySnapshot,
} from './management-validation'
import {
	parseRuntimeMeta,
	validateRuntimePortableData,
	validateVaultProvisionValue,
} from './validation'
import {
	parsePluginControlManifestIndex,
	parsePluginControlFileChunk,
	ScriptExecutionError,
} from '@pluxel/host/internal/agent/runtime'

export type { RuntimeLogFollowInput, RuntimeLogRangeQuery, RuntimeLogStreamsIndex }

export type RuntimeLogClient = Readonly<{
	streams(): Promise<RuntimeLogStreamsIndex>
	meta(streamId: string): Promise<LogStreamMeta>
	range(streamId: string, query: RuntimeLogRangeQuery): Promise<LogRangeResult>
	follow(
		input: RuntimeLogFollowInput,
		observer: (event: RuntimeLogEvent) => void | Promise<void>,
	): Promise<Disposable>
}>

/** Framework-neutral facade over one borrowed Management capability from the page session. */
export type RuntimeManagementClient = Readonly<{
	describe(): Promise<RuntimeMeta>
	materials: Readonly<{
		manifest(input?: PluginControlManifestRequest): Promise<PluginControlManifestIndex>
		file(input: PluginControlFileRequest): Promise<PluginControlFileChunk>
	}>
	updates: Readonly<{
		snapshot(): Promise<RuntimeUpdateSnapshot | null>
		follow(
			observer: (snapshot: RuntimeUpdateSnapshot | null) => void | Promise<void>,
		): Promise<Disposable>
	}>
	catalog: Readonly<{
		snapshot(): Promise<PluginCatalogSnapshot>
		updateLayout(input: PluginCatalogLayoutInput): Promise<PluginCatalogLayoutMutationResult>
	}>
	plugins: Readonly<{
		status(owner: PluginNodeAddress): Promise<PluginStatusQueryResult>
		setAutoStart(
			items: readonly PluginAutoStartBatchItem[],
			options?: ManagedInputMutationOptions,
		): Promise<PluginControlBatchResult>
		applyLifecycleCommands(
			items: readonly PluginLifecycleCommandBatchItem[],
		): Promise<PluginControlBatchResult>
	}>
	deployment: Readonly<{
		status(owner?: PluginNodeAddress): Promise<HostConfigState>
		previewPendingDeployment(): Promise<HostPendingDeployment | null>
		reload(expectedRevision: string): Promise<DeploymentReloadResult>
	}>
	config: Readonly<{
		presentation(
			owner: PluginNodeAddress,
			options?: ConfigPresentationOptions,
		): Promise<ConfigPresentationResult>
		get(owner: PluginNodeAddress): Promise<ConfigResult>
		follow(
			owner: PluginNodeAddress,
			observer: (notice: ConfigRevisionNotice) => void | Promise<void>,
		): Promise<Disposable>
		apply(owner: PluginNodeAddress, expectedDesiredRevision: number): Promise<ConfigResult>
		validate(
			owner: PluginNodeAddress,
			patch: PluginConfigChange,
			options?: ManagedInputMutationOptions,
		): Promise<ConfigResult>
		patch(
			owner: PluginNodeAddress,
			patch: PluginConfigChange,
			options?: ManagedInputMutationOptions,
		): Promise<ConfigResult>
		reset(
			owner: PluginNodeAddress,
			paths?: readonly (readonly string[])[],
			options?: ManagedInputMutationOptions,
		): Promise<ConfigResult>
		patchField(
			owner: PluginNodeAddress,
			input: ConfigFieldMutation,
			options?: ManagedInputMutationOptions,
		): Promise<ConfigResult>
	}>
	policy: Readonly<{
		get(): Promise<PolicyResult>
		validate(values: HostPolicyPatch): Promise<PolicyResult>
		patch(values: HostPolicyPatch, options?: ManagedInputMutationOptions): Promise<PolicyResult>
		reset(
			targets?: readonly HostPolicyResetTarget[],
			options?: ManagedInputMutationOptions,
		): Promise<PolicyResult>
	}>
	dependencies: Readonly<{
		graph(): Promise<PluginDependencyGraphSnapshot>
		inspectConsumerRequirements(
			consumer: PluginNodeAddress,
		): Promise<PluginConsumerRequirementsInspectionResult>
		setConsumerOverride(
			input: {
				consumer: PluginNodeAddress
				requirement: PluginDefinitionAddress
				provider: PluginNodeAddress | null
			},
			options?: ManagedInputMutationOptions,
		): Promise<PluginDependencyMutationResult>
		inspectProviderPolicy(
			policyOwner: PluginNodeAddress,
		): Promise<PluginProviderPolicyInspectionResult>
		setProviderPolicyDefault(
			input: {
				policyOwner: PluginNodeAddress
				provider: PluginNodeAddress | null
			},
			options?: ManagedInputMutationOptions,
		): Promise<PluginDependencyMutationResult>
	}>
	forks: Readonly<{
		ensure(
			input: {
				fork: PluginForkNodeAddress
				autoStart?: boolean
				config?: Readonly<Record<string, unknown>>
				selectFor?: {
					consumer: PluginNodeAddress
					requirement: PluginDefinitionAddress
				}
			},
			options?: ForkMutationOptions,
		): Promise<EnsureForkResult>
		remove(fork: PluginForkNodeAddress, options?: ForkMutationOptions): Promise<RemoveForkResult>
	}>
	logging: Readonly<LoggingHandleApi>
	outboundHttp: OutboundHttpHandleApi
	logs: RuntimeLogClient
	security: RuntimeSecurityClient
}>

export function createRuntimeManagementClient(
	management: RpcStub<RuntimeManagementTarget>,
): RuntimeManagementClient {
	assertManagementTarget(management)
	const call = <T>(
		run: (target: RpcStub<RuntimeManagementTarget>) => PromiseLike<unknown> | unknown,
		parse: (input: unknown) => T | Promise<T>,
	): Promise<T> => readPortableResult(run(management), parse)

	const client: RuntimeManagementClient = {
		describe: () => call((root) => root.describeDto(), parseRuntimeMeta),
		materials: Object.freeze({
			manifest: (input) =>
				call(
					(root) => root.pluginControlManifestDto(input),
					(value) => materialResponse(value, parsePluginControlManifestIndex),
				),
			file: (input) =>
				call(
					(root) => root.pluginControlFileDto(input),
					(value) => materialResponse(value, parsePluginControlFileChunk),
				),
		}),
		updates: Object.freeze({
			snapshot: () => call((root) => root.runtimeUpdateDto(), cloneRuntimeUpdateSnapshot),
			follow: async (observer) => {
				if (typeof observer !== 'function')
					throw new TypeError('Update observer must be a function')
				const subscription = await management.followRuntimeUpdates(async (snapshot) => {
					await observer(cloneRuntimeUpdateSnapshot(snapshot))
				})
				if (!subscription || typeof subscription[Symbol.dispose] !== 'function')
					throw new TypeError('Update follow did not return a disposable subscription')
				return subscription
			},
		}),
		catalog: Object.freeze({
			snapshot: () => call((root) => root.pluginCatalogDto(), parsePluginCatalogSnapshot),
			updateLayout: (input) =>
				call(
					(root) =>
						root.updatePluginCatalogLayoutDto({
							sections:
								input.sections === null
									? null
									: input.sections.map((section) => ({
											sectionId: section.sectionId,
											name: section.name,
											nodes: [...section.nodes],
										})),
						}),
					parsePluginCatalogLayoutMutationResult,
				),
		}),
		plugins: Object.freeze({
			status: (owner) => call((root) => root.pluginStatusDto(owner), parsePluginStatusQueryResult),
			setAutoStart: (items, options) =>
				call(
					(root) => root.setPluginAutoStartDto([...items], options),
					parsePluginControlBatchResult,
				),
			applyLifecycleCommands: (items) =>
				call(
					(root) => root.applyPluginLifecycleCommandsDto([...items]),
					parsePluginControlBatchResult,
				),
		}),
		deployment: Object.freeze({
			status: (owner?: PluginNodeAddress) =>
				call(
					(root) =>
						owner === undefined ? root.deploymentStatusDto() : root.deploymentStatusDto(owner),
					parseConfigState,
				),
			previewPendingDeployment: () =>
				call((root) => root.previewPendingDeploymentDto(), parsePendingDeployment),
			reload: (revision: string) =>
				call((root) => root.reloadDeploymentDto(revision), parseDeploymentReload),
		}),
		config: Object.freeze({
			presentation: (owner, options) =>
				call(
					(root) =>
						options?.locale === undefined
							? root.pluginConfigPresentationDto(owner)
							: root.pluginConfigPresentationDto(owner, options.locale),
					parseConfigPresentationResult,
				),
			get: (owner) => call((root) => root.pluginConfigDto(owner), decodeConfigResult),
			follow: async (owner, observer) => {
				if (typeof observer !== 'function')
					throw new TypeError('Config observer must be a function')
				return await management.followPluginConfig(owner, async (notice) =>
					observer(parseConfigRevisionNotice(notice)),
				)
			},
			apply: (owner, revision) =>
				call((root) => root.applyPluginConfigDto(owner, revision), decodeConfigResult),
			validate: (owner, patch, options) =>
				encodeConfigMutation(patch).then((wire) =>
					call((root) => root.validatePluginConfigDto(owner, wire, options), decodeConfigResult),
				),
			patch: (owner, patch, options) =>
				encodeConfigMutation(patch).then((wire) =>
					call((root) => root.patchPluginConfigDto(owner, wire, options), decodeConfigResult),
				),
			reset: (owner, paths, options) =>
				call((root) => root.resetPluginConfigDto(owner, paths, options), decodeConfigResult),
			patchField: (owner, input, options) =>
				encodeConfigMutation(input).then((wire) =>
					call((root) => root.patchPluginConfigFieldDto(owner, wire, options), decodeConfigResult),
				),
		}),
		policy: Object.freeze({
			get: () => call((root) => root.hostPolicyDto(), parsePolicyResult),
			validate: (values) => call((root) => root.validateHostPolicyDto(values), parsePolicyResult),
			patch: (values, options) =>
				call((root) => root.patchHostPolicyDto(values, options), parsePolicyResult),
			reset: (targets, options) =>
				call((root) => root.resetHostPolicyDto(targets, options), parsePolicyResult),
		}),
		dependencies: Object.freeze({
			graph: () =>
				call((root) => root.pluginDependencyGraphDto(), parsePluginDependencyGraphSnapshot),
			inspectConsumerRequirements: (consumer) =>
				call(
					(root) => root.inspectPluginConsumerRequirementsDto(consumer),
					parsePluginConsumerRequirementsInspectionResult,
				),
			setConsumerOverride: (input, options) =>
				call(
					(root) => root.setPluginConsumerOverrideDto(input, options),
					parsePluginDependencyMutationResult,
				),
			inspectProviderPolicy: (policyOwner) =>
				call(
					(root) => root.inspectPluginProviderPolicyDto(policyOwner),
					parsePluginProviderPolicyInspectionResult,
				),
			setProviderPolicyDefault: (input, options) =>
				call(
					(root) => root.setPluginProviderPolicyDefaultDto(input, options),
					parsePluginDependencyMutationResult,
				),
		}),
		forks: Object.freeze({
			ensure: async (input, options) => {
				const wire =
					input.config === undefined
						? input
						: { ...input, config: await encodeConfigMutation(input.config) }
				return call((root) => root.ensurePluginForkDto(wire, options), parseEnsureForkResult)
			},
			remove: (input, options) =>
				call((root) => root.removePluginForkDto(input, options), parseRemoveForkResult),
		}),
		logging: Object.freeze({
			getPolicy: () =>
				call((root) => root.getLogPolicyDto(), parseVersionedPluginLogPolicySnapshot),
			replacePolicy: (expectedRevision, snapshot) =>
				call(
					(root) => root.replaceLogPolicyDto(expectedRevision, snapshot),
					parsePluginLogPolicyMutationResult,
				),
			setDefaultLevel: (expectedRevision, level) =>
				call(
					(root) => root.setDefaultLogLevelDto(expectedRevision, level),
					parsePluginLogPolicyMutationResult,
				),
			setPluginLevel: (expectedRevision, owner, level) =>
				call(
					(root) => root.setPluginLogLevelDto(expectedRevision, owner, level),
					parsePluginLogPolicyMutationResult,
				),
			clearPluginLevel: (expectedRevision, owner) =>
				call(
					(root) => root.clearPluginLogLevelDto(expectedRevision, owner),
					parsePluginLogPolicyMutationResult,
				),
			resetPolicy: (expectedRevision) =>
				call(
					(root) => root.resetLogPolicyDto(expectedRevision),
					parseVersionedPluginLogPolicySnapshot,
				),
		}),
		outboundHttp: Object.freeze({
			get: (owner) => call((root) => root.getOutboundHttpDto(owner), parseOutboundHttpSnapshot),
			save: (owner, expectedRevision, settings) =>
				call(
					(root) => root.saveOutboundHttpDto(owner, expectedRevision, settings),
					parseOutboundHttpSaveResult,
				),
		}),
		logs: Object.freeze({
			streams: () => call((root) => root.logStreamsDto(), parseRuntimeLogStreamsIndex),
			meta: (streamId) => call((root) => root.logMetaDto(streamId), parseLogStreamMeta),
			range: (streamId, query) =>
				call((root) => root.logRangeDto(streamId, query), parseLogRangeResult),
			follow: async (input, observer) => {
				if (typeof observer !== 'function') throw new TypeError('Log observer must be a function')
				const subscription = await management.followLogs(input, async (event) => {
					await observer(parseRuntimeLogEvent(event))
				})
				if (!subscription || typeof subscription[Symbol.dispose] !== 'function') {
					throw new TypeError('Log follow did not return a disposable subscription')
				}
				return subscription
			},
		}),
		security: Object.freeze({
			readOverview: () => call((root) => root.securityOverviewDto(), parseSecurityOverview),
			listEvents: (limit) =>
				call((root) => root.securityEventsDto(limit), parseSecurityAuditEvents),
			vault: Object.freeze({
				scopes: () => call((root) => root.vaultScopesDto(), parseVaultScopeUsages),
				metadata: (scope: VaultMetadataScope, options?: Omit<VaultListOptions, 'signal'>) =>
					call((root) => root.vaultMetadataDto(scope, options), parseVaultMetadata),
				unlock: (options?: Pick<VaultUnlockOptions, 'identity'>) =>
					call((root) => root.vaultUnlockDto(options?.identity), parseVaultAdminState),
				ensureHostKey: () =>
					call((root) => root.vaultEnsureHostKeyDto(), parseVaultPublicKeyResult),
				generateVaultDeployKey: () =>
					call((root) => root.vaultGenerateDeployKeyDto(), parseVaultKeyPair),
				setDeployRecipients: (publicKeys: readonly string[]) =>
					call((root) => root.vaultSetDeployRecipientsDto([...publicKeys]), parseVaultAdminState),
				rotateDataKey: () => call((root) => root.vaultRotateDataKeyDto(), parseVaultAdminState),
				rotateHostKey: () => call((root) => root.vaultRotateHostKeyDto(), parseVaultAdminState),
				async provision(change: VaultProvisionChange) {
					const { owner, namespace, key, kind, action } = change
					const scope = { owner, ...(namespace === undefined ? {} : { namespace }), key, kind }
					if (action === 'delete') {
						await management.vaultProvision({ ...scope, action })
						return
					}
					let bytes: Uint8Array
					if (change.kind === 'kv') {
						validateVaultProvisionValue(change.value)
						bytes = new TextEncoder().encode(JSON.stringify(change.value))
					} else {
						if (!(change.bytes instanceof Uint8Array))
							throw new TypeError('Vault blob requires bytes')
						bytes = change.bytes
					}
					if (bytes.byteLength > VAULT_PROVISION_BYTES)
						throw new ManagementPayloadLimitError('Vault provisioning input', VAULT_PROVISION_BYTES)
					const payload = bytes.slice()
					try {
						await management.vaultProvision({
							...scope,
							action,
							payload: streamManagementBytes(payload),
						})
					} finally {
						payload.fill(0)
						if (change.kind === 'kv') bytes.fill(0)
					}
				},
			}),
		}),
	}
	return Object.freeze(client)
}

function materialResponse<T>(input: unknown, parse: (value: unknown) => T): T {
	validateRuntimePortableData(input, 'control material response')
	if (!input || typeof input !== 'object' || Array.isArray(input))
		throw new TypeError('Invalid control material response')
	const value = input as Record<string, unknown>
	if (value.ok === true && Object.keys(value).length === 2 && Object.hasOwn(value, 'value'))
		return parse(value.value)
	if (
		value.ok === false &&
		Object.keys(value).length === 2 &&
		value.error &&
		typeof value.error === 'object'
	) {
		const error = value.error as Record<string, unknown>
		if (
			typeof error.code === 'string' &&
			typeof error.message === 'string' &&
			Object.keys(error).every((key) => ['code', 'message', 'stack'].includes(key)) &&
			(error.stack === undefined || typeof error.stack === 'string')
		) {
			const failure = new ScriptExecutionError(error.code, error.message)
			if (typeof error.stack === 'string') failure.stack = error.stack
			throw failure
		}
	}
	throw new TypeError('Invalid control material response envelope')
}

async function readPortableResult<T>(
	resultPromise: PromiseLike<unknown> | unknown,
	parse: (input: unknown) => T | Promise<T>,
): Promise<T> {
	const result = await resultPromise
	const dispose =
		result && (typeof result === 'object' || typeof result === 'function')
			? Object.getOwnPropertyDescriptor(result, Symbol.dispose)?.value
			: undefined
	try {
		if (
			typeof dispose === 'function' &&
			!Reflect.deleteProperty(result as object, Symbol.dispose)
		) {
			throw new TypeError('Management result disposer must be configurable')
		}
		return await parse(result)
	} finally {
		if (typeof dispose === 'function') dispose.call(result)
	}
}

function assertManagementTarget(
	value: RpcStub<RuntimeManagementTarget>,
): asserts value is RpcStub<RuntimeManagementTarget> {
	if ((!value || typeof value !== 'object') && typeof value !== 'function') {
		throw new TypeError("Management target must be a Cap'n Web stub")
	}
}
