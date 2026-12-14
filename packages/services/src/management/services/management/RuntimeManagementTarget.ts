import {
	encodeConfigResult,
	readConfigMutation,
	type ConfigWireResult,
} from '../../web/config-wire'
import { listSecurityEvents, requireVaultHost, resolveContextService } from '@pluxel/core/internal'
import { requireOutboundHttp } from '@pluxel/core/host'
import { validateRuntimePortableData } from '../../web/validation'

import { Management } from '../../token'
import { ManagementAccessAuthority } from '../../access'
import { readManagementHostOptions } from '../../host-options'
import {
	observePluginConfig,
	readHostConfigState,
	previewPendingDeployment,
	reloadSavedConfig,
	describeDeploymentReloadFailure,
	projectDeploymentReload,
	ensureFork,
	removeFork,
	projectPluginApplyReport,
	projectHostPolicyResult,
	createHostPolicy,
	requirePluginHostCoordinator,
	requireHostPolicyStore,
} from '@pluxel/host/internal'
import type {
	ConfigRevisionNotice,
	HostConfigState,
	HostPendingDeployment,
	HostPolicy,
	HostPolicyResetTarget,
	HostPolicyResult,
	RuntimeUpdateSnapshot,
} from '@pluxel/host'
import type {
	PluginControlFileChunk,
	PluginControlManifestIndex,
	ScriptControlResponse,
} from '@pluxel/host/script-control'
import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	OutboundHttpError,
	type Context,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { RpcTarget, type RpcStub } from 'capnweb'
import {
	readPluginCatalog,
	writePluginCatalogLayout,
} from '../../api/features/pluginCatalog/service'
import {
	PluginCatalogLayoutError,
	PluginCatalogLayoutPersistenceError,
} from './PluginCatalogLayoutService'
import {
	pluginConfigGet,
	pluginConfigPatch,
	pluginConfigApply,
	pluginConfigValidate,
	pluginConfigReset,
	pluginConfigPatchField,
	pluginConfigPresentation,
} from '../../api/usecases/pluginConfig'
import {
	inspectPluginConsumerRequirements,
	inspectPluginProviderPolicy,
	setPluginConsumerOverride as applyPluginConsumerOverride,
	setPluginProviderPolicyDefault as applyPluginProviderPolicyDefault,
} from '../../api/usecases/pluginDependencies'
import {
	PluginNodeUnavailableError,
	requireAvailablePluginNode,
} from '../../api/usecases/pluginNode'
import { pluginDependencyGraph } from '../../api/usecases/pluginDependencyGraph'
import { applyLifecycleCommands, setAutoStart } from '../../api/usecases/pluginStatus'
import { logsFollow, logsIndex, logsMeta, logsRange } from '../../api/usecases/logs'
import { pluginStatus as readPluginStatus } from '../../api/usecases/plugins'
import { requireContextRuntimeLogging } from '@pluxel/core/logging/internal'
import {
	type LogFilter,
	type LogRangeResult,
	type LogStreamMeta,
	type PluginLogPolicyMutationResult,
	type PluginLogPolicySnapshot,
	type RuntimeLogEvent,
	type RuntimeLogLine,
	type RuntimePluginLogLevel,
	type VersionedPluginLogPolicySnapshot,
} from '@pluxel/core/logging'
import {
	type VaultAdmin,
	type VaultAdminState,
	type VaultKeyPair,
	type VaultMetadata,
	type VaultScopeUsage,
} from '@pluxel/core/vault'
import {
	VAULT_PROVISION_BYTES,
	type SecurityOverview,
	type SecurityAuditEvent,
} from '../../web/security'
import { RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES } from '../../web/session/limits'
import { readManagementBytes } from '../../web/session/transfer'
import {
	type RuntimeLogFollowInput,
	type RuntimeLogStreamsIndex,
	type RuntimeLogObserver,
	type RuntimeSubscriptionTarget,
	type RuntimeManagementTarget,
	type RuntimeOutboundHttpSaveDto,
} from '../../web/management-target'
import {
	type ConfigResult,
	type DeploymentReloadResult,
	type PolicyResult,
	type ForkMutationOptions,
	type ConfigPresentationResult,
	type RuntimeMeta,
	type EnsureForkResult,
	type RemoveForkResult,
	type PluginConsumerRequirementsInspectionResult,
	type PluginDependencyGraphSnapshot,
	type PluginDependencyMutationResult,
	type PluginProviderPolicyInspectionResult,
	type PluginCatalogLayoutInput,
	type PluginCatalogLayoutMutationResult,
	type PluginCatalogSnapshot,
	type PluginControlBatchResult,
	type PluginStatusQueryResult,
	type OutboundHttpSnapshot,
} from '../../web/protocol'
import {
	parseConfigPresentationResult,
	parsePolicyResult,
	parsePluginControlBatchResult,
} from '../../web/management-validation'
import { estimateRuntimeRpcPayloadBytes, prepareRuntimeLogRangeForRpc } from './log-transport'
import {
	createPluginControlMaterialReader,
	readPluginControlMaterials,
	scriptFailure,
	type PluginControlMaterialReader,
} from '@pluxel/host/internal/agent/runtime'

/** Assert the producer's existing snapshot without rebuilding its value tree. */
function checkedDto<const T>(value: T): T {
	validateRuntimePortableData(value, 'Management DTO', true)
	return value
}

export class RuntimeManagementTargetImpl extends RpcTarget implements RuntimeManagementTarget {
	private readonly ctx: Context
	readonly #policy: HostPolicy
	readonly #materials: PluginControlMaterialReader
	get #admission() {
		return this.signal ? { signal: this.signal } : undefined
	}

	constructor(
		ctx: Context,
		private readonly signal?: AbortSignal,
	) {
		super()
		this.ctx = ctx
		this.#policy = createHostPolicy(ctx, requireHostPolicyStore(ctx))
		this.#materials = createPluginControlMaterialReader(
			() => readPluginControlMaterials(ctx, this.#admission),
			{ signal },
		)
	}

	async pluginControlManifestDto(
		input?: unknown,
	): Promise<ScriptControlResponse<PluginControlManifestIndex>> {
		this.signal?.throwIfAborted()
		try {
			const value = await this.#materials.manifest(input)
			this.signal?.throwIfAborted()
			return checkedDto({ ok: true, value })
		} catch (error) {
			this.signal?.throwIfAborted()
			return checkedDto({ ok: false, error: scriptFailure(error, 'control_material_unavailable') })
		}
	}

	pluginControlFileDto(input: unknown): ScriptControlResponse<PluginControlFileChunk> {
		this.signal?.throwIfAborted()
		try {
			return checkedDto({ ok: true, value: this.#materials.file(input) })
		} catch (error) {
			return checkedDto({ ok: false, error: scriptFailure(error, 'control_file_unavailable') })
		}
	}

	[Symbol.dispose](): void {
		this.#materials[Symbol.dispose]()
	}

	describeDto(): RuntimeMeta {
		this.signal?.throwIfAborted()
		const management = resolveContextService(this.ctx.root, Management)
		if (!management) throw new Error('Runtime Management is unavailable')
		return checkedDto(management.describe())
	}

	runtimeUpdateDto(): RuntimeUpdateSnapshot | null {
		this.signal?.throwIfAborted()
		return checkedDto(readManagementHostOptions(this.ctx)?.recentUpdate?.latestUpdate?.() ?? null)
	}

	followRuntimeUpdates(observer: (snapshot: unknown) => Promise<void>): RuntimeSubscriptionTarget {
		this.signal?.throwIfAborted()
		const source = readManagementHostOptions(this.ctx)?.recentUpdate
		return new RuntimeUpdateSubscription<RuntimeUpdateSnapshot | null>(
			observer as RpcStub<(snapshot: unknown) => Promise<void>>,
			this.signal,
			(notify) => {
				const unsubscribe = source?.subscribeUpdates?.(notify) ?? (() => {})
				notify(source?.latestUpdate?.() ?? null)
				return unsubscribe
			},
		)
	}

	async pluginCatalogDto(): Promise<PluginCatalogSnapshot> {
		this.signal?.throwIfAborted()
		return checkedDto(await readPluginCatalog(this.ctx, this.#admission))
	}

	async pluginStatusDto(owner: unknown): Promise<PluginStatusQueryResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) {
			return checkedDto({
				ok: false,
				code: 'invalid_input',
				state: 'unchanged',
				error: 'Invalid Plugin node address',
			})
		}
		return checkedDto({
			ok: true,
			value: await readPluginStatus(this.ctx, address, this.#admission),
		})
	}

	async updatePluginCatalogLayoutDto(input: unknown): Promise<PluginCatalogLayoutMutationResult> {
		this.signal?.throwIfAborted()
		const parsed = parseRpcPluginCatalogLayout(input)
		if (parsed.ok === false) {
			return checkedDto({
				ok: false,
				code: 'invalid_input',
				state: 'unchanged',
				error: parsed.error,
			})
		}
		try {
			return checkedDto({
				ok: true,
				sections: await writePluginCatalogLayout(this.ctx, parsed.value, this.#admission),
			})
		} catch (error) {
			if (error instanceof PluginCatalogLayoutError) {
				return checkedDto({
					ok: false,
					code: 'mutation_rejected',
					state: 'unchanged',
					error: error.message,
				})
			}
			if (error instanceof PluginCatalogLayoutPersistenceError) {
				return checkedDto({
					ok: false,
					code: 'persistence_failed',
					state: 'unknown',
					error: error.message,
				})
			}
			throw error
		}
	}

	async pluginConfigPresentationDto(
		owner: unknown,
		locale?: unknown,
	): Promise<ConfigPresentationResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) {
			return checkedDto({
				ok: false as const,
				code: 'invalid_input' as const,
				message: 'Invalid Plugin node address',
			})
		}
		let resolvedLocale: string | undefined
		if (locale !== undefined) {
			if (
				typeof locale !== 'string' ||
				locale.length === 0 ||
				locale.length > 35 ||
				!/^[a-zA-Z0-9_-]+$/.test(locale)
			) {
				return checkedDto({
					ok: false as const,
					code: 'invalid_input' as const,
					message: 'Invalid presentation locale tag',
				})
			}
			resolvedLocale = locale
		}
		return parseConfigPresentationResult(
			await pluginConfigPresentation(this.ctx, address, {
				...this.#admission,
				...(resolvedLocale === undefined ? {} : { locale: resolvedLocale }),
			}),
		)
	}

	deploymentStatusDto(owner?: unknown): HostConfigState {
		this.signal?.throwIfAborted()
		const address = owner === undefined ? undefined : parseRpcNode(owner)
		if (owner !== undefined && !address) throw new TypeError('Invalid Plugin node address')
		return checkedDto(readHostConfigState(this.ctx, address))
	}

	async previewPendingDeploymentDto(): Promise<HostPendingDeployment | null> {
		this.signal?.throwIfAborted()
		return checkedDto(await previewPendingDeployment(this.ctx, this.#admission))
	}

	async reloadDeploymentDto(expectedRevision: unknown): Promise<DeploymentReloadResult> {
		this.signal?.throwIfAborted()
		if (typeof expectedRevision !== 'string' || !expectedRevision || expectedRevision.length > 512)
			throw new TypeError('A deployment preview revision is required')
		const coordinator = requirePluginHostCoordinator(this.ctx)
		try {
			const result = await reloadSavedConfig(
				this.ctx,
				() => coordinator.catalogSnapshot(),
				'adopt',
				{
					expectedRevision,
					...this.#admission,
				},
			)
			return checkedDto({ ok: true, value: projectDeploymentReload(this.ctx, result) })
		} catch (error) {
			this.signal?.throwIfAborted()
			const failure = describeDeploymentReloadFailure(this.ctx, error)
			if (failure) return checkedDto({ ok: false, ...failure })
			throw error
		}
	}

	async hostPolicyDto(): Promise<PolicyResult> {
		this.signal?.throwIfAborted()
		return this.#projectPolicy(await this.#policy.get(this.#admission))
	}

	async validateHostPolicyDto(values: unknown): Promise<PolicyResult> {
		this.signal?.throwIfAborted()
		const record = readRpcRecord(values)
		if (!record) return invalidPolicyInput('Policy values must be an object')
		return this.#projectPolicy(await this.#policy.validate(record, this.#admission))
	}

	async patchHostPolicyDto(values: unknown, options?: unknown): Promise<PolicyResult> {
		this.signal?.throwIfAborted()
		const record = readRpcRecord(values)
		const parsed = parseManagedInputOptions(options)
		if (!record || !parsed.ok) return invalidPolicyInput('Invalid policy mutation input')
		return this.#projectPolicy(
			await this.#policy.patch(record, { ...parsed.value, ...this.#admission }),
		)
	}

	async resetHostPolicyDto(targets?: unknown, options?: unknown): Promise<PolicyResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok || (targets !== undefined && !Array.isArray(targets)))
			return invalidPolicyInput('Invalid policy reset input')
		return this.#projectPolicy(
			await this.#policy.reset(targets as readonly HostPolicyResetTarget[] | undefined, {
				...parsed.value,
				...this.#admission,
			}),
		)
	}

	#projectPolicy(result: HostPolicyResult): PolicyResult {
		return parsePolicyResult(projectHostPolicyResult(this.ctx, result))
	}

	async pluginConfigDto(owner: unknown): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) return checkedDto(invalidConfigInput('Invalid Plugin node address'))
		return encodeConfigResult(await pluginConfigGet(this.ctx, address, this.#admission))
	}

	followPluginConfig(
		owner: unknown,
		observer: (notice: unknown) => Promise<void>,
	): RuntimeSubscriptionTarget {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) throw new TypeError('Invalid Plugin node address')
		return new RuntimeUpdateSubscription<ConfigRevisionNotice>(
			observer as RpcStub<(snapshot: unknown) => Promise<void>>,
			this.signal,
			(notify) => observePluginConfig(this.ctx, address, notify),
		)
	}

	async applyPluginConfigDto(
		owner: unknown,
		expectedDesiredRevision: number,
	): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) return checkedDto(invalidConfigInput('Invalid Plugin node address'))
		return encodeConfigResult(
			await pluginConfigApply(this.ctx, address, expectedDesiredRevision, this.#admission),
		)
	}

	async patchPluginConfigDto(
		owner: unknown,
		patch: unknown,
		options?: unknown,
	): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) return checkedDto(invalidConfigInput('Invalid Plugin node address'))
		const record = await readConfigMutation(patch, this.signal)
		if (!record) return checkedDto(invalidConfigInput('Config patch must be an object'))
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok) return checkedDto(invalidConfigInput('Invalid config mutation options'))
		return encodeConfigResult(
			await pluginConfigPatch(this.ctx, address, record, { ...parsed.value, ...this.#admission }),
		)
	}

	async validatePluginConfigDto(
		owner: unknown,
		patch: unknown,
		options?: unknown,
	): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		const record = await readConfigMutation(patch, this.signal)
		const parsed = parseManagedInputOptions(options)
		if (!address || !record || !parsed.ok)
			return checkedDto(invalidConfigInput('Invalid config validation input'))
		return encodeConfigResult(
			await pluginConfigValidate(this.ctx, address, record, {
				...parsed.value,
				...this.#admission,
			}),
		)
	}

	async resetPluginConfigDto(
		owner: unknown,
		paths?: unknown,
		options?: unknown,
	): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		const parsed = parseManagedInputOptions(options)
		if (
			!address ||
			!parsed.ok ||
			(paths !== undefined &&
				(!Array.isArray(paths) ||
					paths.some(
						(path) => !Array.isArray(path) || path.some((segment) => typeof segment !== 'string'),
					)))
		) {
			return checkedDto(invalidConfigInput('Invalid config reset input'))
		}
		return encodeConfigResult(
			await pluginConfigReset(
				this.ctx,
				address,
				paths as readonly (readonly string[])[] | undefined,
				{ ...parsed.value, ...this.#admission },
			),
		)
	}

	async patchPluginConfigFieldDto(
		owner: unknown,
		input: unknown,
		options?: unknown,
	): Promise<ConfigWireResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(owner)
		if (!address) return checkedDto(invalidConfigInput('Invalid Plugin node address'))
		const record = await readConfigMutation(input, this.signal)
		if (!record) return checkedDto(invalidConfigInput('Config field mutation must be an object'))
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok) return checkedDto(invalidConfigInput('Invalid config mutation options'))
		return encodeConfigResult(
			await pluginConfigPatchField(this.ctx, address, record, {
				...parsed.value,
				...this.#admission,
			}),
		)
	}

	async pluginDependencyGraphDto(): Promise<PluginDependencyGraphSnapshot> {
		this.signal?.throwIfAborted()
		return checkedDto(await pluginDependencyGraph(this.ctx, this.#admission))
	}

	async inspectPluginConsumerRequirementsDto(
		consumer: unknown,
	): Promise<PluginConsumerRequirementsInspectionResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(consumer)
		if (!address) return checkedDto(invalidDependencyInput('Invalid Plugin node address'))
		try {
			return checkedDto({
				ok: true,
				items: await inspectPluginConsumerRequirements(this.ctx, address, this.#admission),
			})
		} catch (error) {
			return checkedDto(unavailableConsumerRequirementsQuery(error))
		}
	}

	async setPluginConsumerOverrideDto(
		input: unknown,
		options?: unknown,
	): Promise<PluginDependencyMutationResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok) return checkedDto(invalidDependencyInput('Invalid managed input options'))
		const record = readRpcRecord(input)
		const consumer = parseRpcNode(record?.consumer)
		const requirement = parseRpcDefinition(record?.requirement)
		const provider = parseRpcNullableNode(record?.provider)
		if (
			!record ||
			!hasExactKeys(record, ['consumer', 'requirement', 'provider']) ||
			!consumer ||
			!requirement ||
			!provider.ok
		) {
			return checkedDto(invalidDependencyInput('Invalid consumer override input'))
		}
		return checkedDto(
			await applyPluginConsumerOverride(this.ctx, consumer, requirement, provider.value, {
				...parsed.value,
				...this.#admission,
			}),
		)
	}

	async inspectPluginProviderPolicyDto(
		policyOwner: unknown,
	): Promise<PluginProviderPolicyInspectionResult> {
		this.signal?.throwIfAborted()
		const address = parseRpcNode(policyOwner)
		if (!address) return checkedDto(invalidDependencyInput('Invalid Plugin node address'))
		try {
			return checkedDto({
				ok: true,
				value: await inspectPluginProviderPolicy(this.ctx, address, this.#admission),
			})
		} catch (error) {
			return checkedDto(unavailableProviderPolicyQuery(error))
		}
	}

	async setPluginProviderPolicyDefaultDto(
		input: unknown,
		options?: unknown,
	): Promise<PluginDependencyMutationResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok) return checkedDto(invalidDependencyInput('Invalid managed input options'))
		const record = readRpcRecord(input)
		const policyOwner = parseRpcNode(record?.policyOwner)
		const provider = parseRpcNullableNode(record?.provider)
		if (
			!record ||
			!hasExactKeys(record, ['policyOwner', 'provider']) ||
			!policyOwner ||
			!provider.ok
		) {
			return checkedDto(invalidDependencyInput('Invalid provider policy input'))
		}
		return checkedDto(
			await applyPluginProviderPolicyDefault(this.ctx, policyOwner, provider.value, {
				...parsed.value,
				...this.#admission,
			}),
		)
	}

	async ensurePluginForkDto(input: unknown, options?: unknown): Promise<EnsureForkResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options, true)
		if (!parsed.ok) return checkedDto(invalidDependencyInput('Invalid managed input options'))
		const record = readRpcRecord(input)
		const fork = parseRpcNode(record?.fork)
		const autoStart = record?.autoStart
		const selectFor = parseRpcForkSelection(record?.selectFor)
		const config =
			record?.config === undefined
				? undefined
				: await readConfigMutation(record.config, this.signal)
		if (
			!record ||
			!hasOnlyKeys(record, ['fork', 'autoStart', 'selectFor', 'config']) ||
			(record.config !== undefined && !config) ||
			fork?.variant !== 'fork' ||
			(autoStart !== undefined && typeof autoStart !== 'boolean') ||
			!selectFor.ok
		) {
			return checkedDto({
				ok: false,
				code: 'invalid_input',
				state: 'unchanged',
				error: 'Invalid fork input',
			})
		}
		const result = await ensureFork(this.ctx, fork, {
			autoStart: autoStart as boolean | undefined,
			config,
			...parsed.value,
			...this.#admission,
			...(selectFor.value === undefined ? {} : { selectFor: selectFor.value }),
		})
		if (result.ok === true) {
			return checkedDto({
				ok: true,
				status: result.status,
				fork: result.node,
				report: projectPluginApplyReport(this.ctx, result.report),
			})
		}
		if (result.code === 'persistence_failed') {
			return checkedDto({
				ok: false,
				code: result.code,
				state: result.state,
				error: result.message,
			})
		}
		return checkedDto({
			ok: false,
			code: result.code,
			state: result.state,
			error: result.message,
			...(result.code === 'invalid_config' && result.errors ? { errors: result.errors } : {}),
		})
	}

	async removePluginForkDto(input: unknown, options?: unknown): Promise<RemoveForkResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options, true)
		if (!parsed.ok) return checkedDto(invalidDependencyInput('Invalid managed input options'))
		const fork = parseRpcNode(input)
		if (fork?.variant !== 'fork') {
			return checkedDto({
				ok: false,
				code: 'invalid_input',
				state: 'unchanged',
				error: 'Invalid fork removal input',
			})
		}
		const result = await removeFork(this.ctx, fork, { ...parsed.value, ...this.#admission })
		if (result.ok === true) {
			if (result.status === 'already-absent') {
				return checkedDto({
					ok: true,
					status: result.status,
					fork: result.node,
				})
			}
			return checkedDto({
				ok: true,
				status: result.status,
				fork: result.node,
				report: projectPluginApplyReport(this.ctx, result.report),
			})
		}
		if (result.code === 'fork_referenced') {
			return checkedDto({
				ok: false,
				code: result.code,
				state: result.state,
				references: Object.freeze(
					result.references.map((reference) =>
						Object.freeze({
							consumer: parsePluginNodeAddress(reference.consumer),
							requirement: parsePluginDefinitionAddress(reference.requirement),
						}),
					),
				),
				error: result.message,
			})
		}
		if (result.code === 'persistence_failed') {
			return checkedDto({
				ok: false,
				code: result.code,
				state: result.state,
				fork: result.node,
				...(result.report ? { report: projectPluginApplyReport(this.ctx, result.report) } : {}),
				error: result.message,
			})
		}
		return checkedDto({
			ok: false,
			code: result.code,
			state: result.state,
			error: result.message,
		})
	}

	async setPluginAutoStartDto(
		items: unknown,
		options?: unknown,
	): Promise<PluginControlBatchResult> {
		this.signal?.throwIfAborted()
		const parsed = parseManagedInputOptions(options)
		if (!parsed.ok)
			return {
				ok: false,
				status: 'rejected',
				code: 'invalid_input',
				state: 'unchanged',
				error: 'Invalid managed input options',
				results: [],
			}
		return parsePluginControlBatchResult(
			await setAutoStart(this.ctx, items, { ...parsed.value, ...this.#admission }),
		)
	}

	async applyPluginLifecycleCommandsDto(items: unknown): Promise<PluginControlBatchResult> {
		this.signal?.throwIfAborted()
		return parsePluginControlBatchResult(
			await applyLifecycleCommands(this.ctx, items, this.#admission),
		)
	}

	async getLogPolicyDto(): Promise<VersionedPluginLogPolicySnapshot> {
		this.signal?.throwIfAborted()
		const logging = requireContextRuntimeLogging(this.ctx)
		await logging.ready
		return checkedDto(logging.policy.describe())
	}

	async replaceLogPolicyDto(
		expectedRevision: number,
		snapshot: PluginLogPolicySnapshot,
	): Promise<PluginLogPolicyMutationResult> {
		this.signal?.throwIfAborted()
		const policy = await this.#logPolicy(expectedRevision)
		return checkedDto(policy.replace(snapshot))
	}

	async setDefaultLogLevelDto(
		expectedRevision: number,
		level: RuntimePluginLogLevel,
	): Promise<PluginLogPolicyMutationResult> {
		this.signal?.throwIfAborted()
		const policy = await this.#logPolicy(expectedRevision)
		return checkedDto(policy.setDefaultLevel(level))
	}

	async setPluginLogLevelDto(
		expectedRevision: number,
		owner: PluginNodeAddress,
		level: RuntimePluginLogLevel,
	): Promise<PluginLogPolicyMutationResult> {
		this.signal?.throwIfAborted()
		const policy = await this.#logPolicy(expectedRevision)
		return checkedDto(policy.setPluginLevel(owner, level))
	}

	async clearPluginLogLevelDto(
		expectedRevision: number,
		owner: PluginNodeAddress,
	): Promise<PluginLogPolicyMutationResult> {
		this.signal?.throwIfAborted()
		const policy = await this.#logPolicy(expectedRevision)
		return checkedDto(policy.clearPluginLevel(owner))
	}

	async resetLogPolicyDto(expectedRevision: number): Promise<VersionedPluginLogPolicySnapshot> {
		this.signal?.throwIfAborted()
		const policy = await this.#logPolicy(expectedRevision)
		policy.reset()
		return checkedDto(policy.describe())
	}

	async getOutboundHttpDto(input: unknown): Promise<OutboundHttpSnapshot> {
		this.signal?.throwIfAborted()
		const owner = outboundHttpOwner(input)
		if (owner !== null) {
			await requirePluginHostCoordinator(this.ctx).readCommittedState(
				(view) => requireAvailablePluginNode(view, owner),
				this.#admission,
			)
		}
		const snapshot = await requireOutboundHttp(this.ctx.root).snapshot(owner)
		this.signal?.throwIfAborted()
		return checkedDto(snapshot)
	}

	async saveOutboundHttpDto(
		input: unknown,
		expectedRevision: unknown,
		settings: unknown,
	): Promise<RuntimeOutboundHttpSaveDto> {
		this.signal?.throwIfAborted()
		const owner = outboundHttpOwner(input)
		if (
			typeof expectedRevision !== 'number' ||
			!Number.isSafeInteger(expectedRevision) ||
			expectedRevision < 0
		) {
			throw new TypeError('Outbound HTTP revision must be a non-negative safe integer')
		}
		validateRuntimePortableData(settings, 'Outbound HTTP settings', true)

		let saved
		try {
			saved = await requirePluginHostCoordinator(this.ctx).runExclusive(
				'outbound-http-save',
				async (session) => {
					if (owner !== null) {
						session.readCommitted((view) => requireAvailablePluginNode(view, owner))
					}
					return requireOutboundHttp(this.ctx.root).save(owner, expectedRevision, settings)
				},
				this.#admission,
			)
		} catch (error) {
			if (
				error instanceof OutboundHttpError &&
				(error.code === 'revision_conflict' || error.code === 'management_disabled')
			) {
				return checkedDto({ ok: false, code: error.code, error: error.message })
			}
			throw error
		}

		// Retirement can drain active response bodies. Release the Host gate before awaiting it.
		const cleanupError = await saved.cleanup
		return checkedDto({
			ok: true,
			value: {
				snapshot: saved.snapshot,
				...(cleanupError === undefined ? {} : { cleanupError }),
			},
		})
	}

	logStreamsDto(): RuntimeLogStreamsIndex {
		this.signal?.throwIfAborted()
		return checkedDto(logsIndex(this.ctx))
	}

	logMetaDto(streamId: unknown): LogStreamMeta {
		this.signal?.throwIfAborted()
		return checkedDto(logsMeta(this.ctx, { streamId: parseLogStreamId(streamId) }))
	}

	logRangeDto(streamId: unknown, query: unknown): LogRangeResult {
		this.signal?.throwIfAborted()
		const input = parseLogRangeInput(streamId, query)
		return checkedDto(prepareRuntimeLogRangeForRpc(logsRange(this.ctx, input)))
	}

	async followLogs(
		input: unknown,
		observer: RuntimeLogObserver,
	): Promise<RuntimeSubscriptionTarget> {
		this.signal?.throwIfAborted()
		return new RuntimeLogSubscription(
			this.ctx,
			parseLogFollowInput(input),
			observer as RpcStub<RuntimeLogObserver>,
		)
	}

	async securityOverviewDto(): Promise<SecurityOverview> {
		this.signal?.throwIfAborted()
		const managementAccess = resolveContextService(this.ctx.root, ManagementAccessAuthority)
		if (!managementAccess) throw new Error('Runtime Management authentication is unavailable')
		const vault = requireVaultHost(this.ctx.root).admin
		return checkedDto(
			Object.freeze({
				managementAccess: await managementAccess.describe(),
				vault: Object.freeze({ enabled: true as const, state: await vault.describe() }),
			}),
		)
	}

	securityEventsDto(limit?: unknown): readonly SecurityAuditEvent[] {
		this.signal?.throwIfAborted()
		return checkedDto(Object.freeze(listSecurityEvents(this.ctx, parseSecurityEventLimit(limit))))
	}

	async vaultScopesDto(): Promise<readonly VaultScopeUsage[]> {
		this.signal?.throwIfAborted()
		const catalog = await readPluginCatalog(this.ctx, this.#admission)
		const owners = catalog.plugins.map((entry) => entry.address)
		return checkedDto(await requireVaultHost(this.ctx.root).summarizeScopes(owners, this.signal))
	}

	async vaultMetadataDto(input: unknown, options?: unknown): Promise<VaultMetadata> {
		this.signal?.throwIfAborted()
		const scope = readRpcRecord(input)
		const owner = parseRpcNode(scope?.owner)
		if (
			!scope ||
			!owner ||
			!hasOnlyKeys(scope, ['owner', 'namespace', 'kv', 'blobs']) ||
			(scope.namespace !== undefined && typeof scope.namespace !== 'string') ||
			(scope.kv !== undefined && typeof scope.kv !== 'boolean') ||
			(scope.blobs !== undefined && typeof scope.blobs !== 'boolean') ||
			(scope.kv !== true && scope.blobs !== true)
		)
			throw new TypeError('Invalid Vault metadata scope')
		const fields = options === undefined ? {} : readRpcRecord(options)
		if (
			!fields ||
			!hasOnlyKeys(fields, ['prefix', 'after', 'limit']) ||
			(fields.prefix !== undefined && typeof fields.prefix !== 'string') ||
			(fields.after !== undefined && typeof fields.after !== 'string') ||
			(fields.limit !== undefined &&
				(typeof fields.limit !== 'number' ||
					!Number.isSafeInteger(fields.limit) ||
					fields.limit < 1 ||
					fields.limit > 50))
		)
			throw new TypeError('Invalid Vault metadata page. Management accepts a limit from 1 to 50.')
		return checkedDto(
			await this.#vaultAdmin().metadata(
				{
					owner,
					namespace: typeof scope.namespace === 'string' ? scope.namespace : undefined,
					kv: scope.kv === true,
					blobs: scope.blobs === true,
				},
				{
					prefix: fields.prefix as string | undefined,
					after: fields.after as string | undefined,
					limit: (fields.limit as number | undefined) ?? 50,
					...this.#admission,
				},
			),
		)
	}

	async vaultUnlockDto(identity?: unknown): Promise<VaultAdminState> {
		this.signal?.throwIfAborted()
		if (identity !== undefined && (typeof identity !== 'string' || identity.length > 16_384))
			throw new TypeError('Invalid Vault unlock identity')
		return checkedDto(
			await this.#vaultAdmin().unlock({
				identity: typeof identity === 'string' ? identity : undefined,
				...this.#admission,
			}),
		)
	}

	async vaultEnsureHostKeyDto(): Promise<Readonly<{ publicKey: string }>> {
		this.signal?.throwIfAborted()
		return checkedDto(
			Object.freeze({ publicKey: await this.#vaultAdmin().ensureHostKey(this.#admission) }),
		)
	}

	async vaultGenerateDeployKeyDto(): Promise<VaultKeyPair> {
		this.signal?.throwIfAborted()
		return checkedDto(
			Object.freeze({ ...(await this.#vaultAdmin().generateVaultDeployKey(this.#admission)) }),
		)
	}

	async vaultSetDeployRecipientsDto(publicKeys: unknown): Promise<VaultAdminState> {
		this.signal?.throwIfAborted()
		return checkedDto(
			await this.#vaultAdmin().setDeployRecipients(
				parseDeployRecipients(publicKeys),
				this.#admission,
			),
		)
	}

	async vaultRotateDataKeyDto(): Promise<VaultAdminState> {
		this.signal?.throwIfAborted()
		return checkedDto(await this.#vaultAdmin().rotateDataKey(this.#admission))
	}

	async vaultRotateHostKeyDto(): Promise<VaultAdminState> {
		this.signal?.throwIfAborted()
		return checkedDto(await this.#vaultAdmin().rotateHostKey(this.#admission))
	}

	async vaultProvision(input: unknown): Promise<void> {
		this.signal?.throwIfAborted()
		const record = readRpcRecord(input)
		const owner = parseRpcNode(record?.owner)
		const { namespace, key, action, kind, payload } = record ?? {}
		if (
			!record ||
			!owner ||
			typeof key !== 'string' ||
			(namespace !== undefined && typeof namespace !== 'string') ||
			(kind !== 'kv' && kind !== 'blob') ||
			!hasOnlyKeys(record, ['owner', 'namespace', 'key', 'kind', 'action', 'payload'])
		)
			throw new TypeError('Invalid Vault provisioning scope')
		const scope = { owner, namespace: typeof namespace === 'string' ? namespace : undefined, key }
		const vault = this.#vaultAdmin()
		if (action === 'delete' && !Object.hasOwn(record, 'payload')) {
			await vault.provision({ ...scope, kind, action }, this.#admission)
			return
		}
		if (action !== 'set' || !(payload instanceof ReadableStream))
			throw new TypeError('Invalid Vault provisioning action or payload')
		const bytes = await readManagementBytes(
			payload,
			VAULT_PROVISION_BYTES,
			'Vault provisioning input',
			this.signal,
		)
		try {
			if (kind === 'blob') await vault.provision({ ...scope, kind, action, bytes }, this.#admission)
			else {
				let value: unknown
				try {
					value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				} catch {
					throw new TypeError('Vault provisioning requires a UTF-8 JSON value')
				}
				await vault.provision({ ...scope, kind, action, value }, this.#admission)
			}
		} finally {
			bytes.fill(0)
		}
	}

	async #logPolicy(expectedRevision: number) {
		const logging = requireContextRuntimeLogging(this.ctx)
		await logging.ready
		this.signal?.throwIfAborted()
		logging.policy.assertRevision(expectedRevision)
		return logging.policy
	}

	#vaultAdmin(): VaultAdmin {
		const vault = requireVaultHost(this.ctx.root).admin
		return vault
	}
}

const MAX_LOG_STREAM_ID = 256
const MAX_LOG_TEXT = 512
const MAX_LOG_RANGE_LINES = 20_000
const MAX_LOG_CALLBACK_LINES = 512
const MAX_LOG_CALLBACK_BYTES = RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES
const MAX_LOG_PENDING_EVENTS = 32
const MAX_LOG_PENDING_BYTES = RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES * 4
const MAX_DEPLOY_RECIPIENTS = 1_000
const MAX_DEPLOY_RECIPIENT_LENGTH = 4_096

type PendingLogEvent = {
	event:
		| Exclude<RuntimeLogEvent, { type: 'append' }>
		| (Extract<RuntimeLogEvent, { type: 'append' }> & {
				lines: RuntimeLogLine[]
		  })
	bytes: number
}

class RuntimeLogSubscription extends RpcTarget implements RuntimeSubscriptionTarget {
	private readonly observer: RpcStub<RuntimeLogObserver>
	private readonly unsubscribe: () => void
	private readonly queue: PendingLogEvent[] = []
	private queuedBytes = 0
	private draining = false
	private active = true

	constructor(ctx: Context, input: RuntimeLogFollowInput, observer: RpcStub<RuntimeLogObserver>) {
		super()
		if (!observer || typeof observer !== 'function' || typeof observer.dup !== 'function') {
			throw new TypeError('Log observer must be an RPC callback')
		}
		this.observer = observer.dup()
		try {
			this.unsubscribe = logsFollow(ctx, input, (event) => this.#enqueue(event))
		} catch (error) {
			this.observer[Symbol.dispose]()
			throw error
		}
	}

	[Symbol.dispose](): void {
		if (!this.active) return
		this.active = false
		this.unsubscribe()
		this.queue.length = 0
		this.queuedBytes = 0
		this.observer[Symbol.dispose]()
	}

	#enqueue(event: RuntimeLogEvent): void {
		if (!this.active) return
		if (event.type === 'reset') {
			this.queue.length = 0
			this.queuedBytes = 0
			this.#push(event)
			this.#startDrain()
			return
		}

		const bytes = estimateRuntimeRpcPayloadBytes(event)
		const oversized =
			bytes > MAX_LOG_CALLBACK_BYTES ||
			(event.type === 'append' && event.lines.length > MAX_LOG_CALLBACK_LINES)
		const tail = this.queue.at(-1)
		if (
			event.type === 'append' &&
			tail?.event.type === 'append' &&
			tail.event.epoch === event.epoch &&
			tail.event.nextSeq === event.fromSeq &&
			tail.event.lines.length + event.lines.length <= MAX_LOG_CALLBACK_LINES &&
			tail.bytes + bytes <= MAX_LOG_CALLBACK_BYTES &&
			this.queuedBytes + bytes <= MAX_LOG_PENDING_BYTES
		) {
			tail.event.lines.push(...event.lines)
			tail.event.nextSeq = event.nextSeq
			tail.bytes += bytes
			this.queuedBytes += bytes
			return
		}
		const overflow =
			this.queue.length >= MAX_LOG_PENDING_EVENTS ||
			this.queuedBytes + bytes > MAX_LOG_PENDING_BYTES
		if (oversized || overflow) {
			const gap = collapseLogGap(
				this.queue.map((item) => item.event),
				event,
			)
			const reset = this.queue[0]?.event.type === 'reset' ? this.queue[0] : undefined
			this.queue.length = 0
			this.queuedBytes = 0
			if (reset) this.#push(reset.event, reset.bytes)
			this.#push(gap)
		} else {
			this.#push(event, bytes)
		}
		this.#startDrain()
	}

	#push(event: RuntimeLogEvent, bytes = estimateRuntimeRpcPayloadBytes(event)): void {
		this.queue.push({
			event: event.type === 'append' ? { ...event, lines: [...event.lines] } : event,
			bytes,
		})
		this.queuedBytes += bytes
	}

	#startDrain(): void {
		if (this.draining) return
		this.draining = true
		queueMicrotask(() => void this.#drain())
	}

	async #drain(): Promise<void> {
		try {
			while (this.active) {
				const item = this.queue.shift()
				if (!item) return
				this.queuedBytes -= item.bytes
				using result = this.observer(item.event)
				await result
			}
		} catch {
			this[Symbol.dispose]()
		} finally {
			this.draining = false
			if (this.active && this.queue.length > 0) this.#startDrain()
		}
	}
}

function parseLogStreamId(input: unknown): string {
	if (typeof input !== 'string') throw new TypeError('Log streamId must be a string')
	const value = input.trim()
	if (!value || value.length > MAX_LOG_STREAM_ID) {
		throw new TypeError(`Log streamId must contain between 1 and ${MAX_LOG_STREAM_ID} characters`)
	}
	return value
}

function parseLogRangeInput(streamId: unknown, input: unknown) {
	const record = readRpcRecord(input)
	if (!record || !hasOnlyKeys(record, ['epoch', 'fromSeq', 'limit', 'filter'])) {
		throw new TypeError('Log range query must be a closed object')
	}
	if (!Number.isSafeInteger(record.epoch) || Number(record.epoch) <= 0) {
		throw new TypeError('Log range epoch must be a positive integer')
	}
	const { fromSeq } = record
	if (fromSeq !== undefined && (typeof fromSeq !== 'string' || !/^\d+$/.test(fromSeq))) {
		throw new TypeError('Log range fromSeq must be an unsigned integer string')
	}
	const limit =
		record.limit === undefined ? undefined : boundedInteger(record.limit, 1, MAX_LOG_RANGE_LINES)
	return Object.freeze({
		streamId: parseLogStreamId(streamId),
		epoch: Number(record.epoch),
		...(typeof fromSeq === 'string' ? { fromSeq } : {}),
		...(limit === undefined ? {} : { limit }),
		...(record.filter === undefined ? {} : { filter: parseLogFilter(record.filter) }),
	})
}

function parseLogFollowInput(input: unknown): RuntimeLogFollowInput {
	const record = readRpcRecord(input)
	if (
		!record ||
		!hasOnlyKeys(record, ['streamId', 'filter']) ||
		!Object.hasOwn(record, 'streamId')
	) {
		throw new TypeError('Log follow input must be a closed object with streamId')
	}
	return Object.freeze({
		streamId: parseLogStreamId(record.streamId),
		...(record.filter === undefined ? {} : { filter: parseLogFilter(record.filter) }),
	})
}

function parseLogFilter(input: unknown): LogFilter {
	const record = readRpcRecord(input)
	if (!record || !hasOnlyKeys(record, ['plugin', 'context', 'displayName', 'category'])) {
		throw new TypeError('Log filter must be a closed object')
	}
	const plugin = record.plugin === undefined ? undefined : parseRpcNode(record.plugin)
	if (record.plugin !== undefined && !plugin) throw new TypeError('Log filter plugin is invalid')
	return Object.freeze({
		...(plugin ? { plugin } : {}),
		...parseOptionalLogText(record, 'context'),
		...parseOptionalLogText(record, 'displayName'),
		...parseOptionalLogText(record, 'category'),
	})
}

function parseOptionalLogText<K extends 'context' | 'displayName' | 'category'>(
	record: Record<string, unknown>,
	key: K,
): Partial<Record<K, string>> {
	const input = record[key]
	if (input === undefined) return {}
	if (typeof input !== 'string') throw new TypeError(`Log filter ${key} must be a string`)
	const value = input.trim()
	if (!value || value.length > MAX_LOG_TEXT) {
		throw new TypeError(`Log filter ${key} must contain between 1 and ${MAX_LOG_TEXT} characters`)
	}
	return { [key]: value } as Partial<Record<K, string>>
}

function parseSecurityEventLimit(input: unknown): number {
	return input === undefined ? 40 : boundedInteger(input, 0, 200)
}

function parseDeployRecipients(input: unknown): string[] {
	if (!Array.isArray(input) || input.length > MAX_DEPLOY_RECIPIENTS) {
		throw new TypeError(
			`Vault deploy recipients must contain at most ${MAX_DEPLOY_RECIPIENTS} items`,
		)
	}
	const seen = new Set<string>()
	const recipients: string[] = []
	for (const [index, raw] of input.entries()) {
		if (typeof raw !== 'string')
			throw new TypeError(`Vault deploy recipient ${index} must be a string`)
		const value = raw.trim()
		if (!value || value.length > MAX_DEPLOY_RECIPIENT_LENGTH) {
			throw new TypeError(`Vault deploy recipient ${index} is invalid`)
		}
		if (!seen.has(value)) {
			seen.add(value)
			recipients.push(value)
		}
	}
	return recipients
}

function boundedInteger(input: unknown, min: number, max: number): number {
	if (!Number.isSafeInteger(input) || Number(input) < min || Number(input) > max) {
		throw new TypeError(`Expected an integer between ${min} and ${max}`)
	}
	return Number(input)
}

function collapseLogGap(
	queued: readonly RuntimeLogEvent[],
	current: Exclude<RuntimeLogEvent, { type: 'reset' }>,
): RuntimeLogEvent {
	const candidates = [...queued, current].filter(
		(event): event is Exclude<RuntimeLogEvent, { type: 'reset' }> =>
			event.type !== 'reset' &&
			event.epoch === current.epoch &&
			event.streamId === current.streamId,
	)
	let from = logEventRange(candidates[0] ?? current).from
	let to = logEventRange(current).to
	for (const event of candidates) {
		const range = logEventRange(event)
		if (compareSequence(range.from, from) < 0) from = range.from
		if (compareSequence(range.to, to) > 0) to = range.to
	}
	return Object.freeze({
		type: 'gap',
		streamId: current.streamId,
		epoch: current.epoch,
		missingFrom: from,
		missingTo: to,
	})
}

function logEventRange(event: Exclude<RuntimeLogEvent, { type: 'reset' }>): {
	from: string
	to: string
} {
	if (event.type === 'gap') return { from: event.missingFrom, to: event.missingTo }
	return { from: event.fromSeq, to: subtractOne(event.nextSeq) }
}

function subtractOne(input: string): string {
	try {
		const value = BigInt(input)
		return (value > 0n ? value - 1n : 0n).toString(10)
	} catch {
		return input
	}
}

function compareSequence(left: string, right: string): number {
	try {
		const a = BigInt(left)
		const b = BigInt(right)
		return a < b ? -1 : a > b ? 1 : 0
	} catch {
		return left.localeCompare(right)
	}
}

function readRpcRecord(input: unknown): Record<string, unknown> | undefined {
	return input && typeof input === 'object' && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: undefined
}

const MAX_PLUGIN_CATALOG_SECTIONS = 10_000
const MAX_PLUGIN_CATALOG_NODES = 10_000
// A source-derived ID may contain the percent-encoded form of a maximal canonical source path.
const MAX_PLUGIN_CATALOG_SECTION_ID = 16_384

function parseRpcPluginCatalogLayout(
	input: unknown,
):
	| Readonly<{ ok: true; value: PluginCatalogLayoutInput }>
	| Readonly<{ ok: false; error: string }> {
	const layout = readRpcRecord(input)
	if (!layout || !hasExactKeys(layout, ['sections'])) {
		return {
			ok: false,
			error: 'Plugin catalog layout must contain only sections (an array or null)',
		}
	}
	if (layout.sections === null) return { ok: true, value: { sections: null } }
	if (!Array.isArray(layout.sections))
		return { ok: false, error: 'sections must be an array or null' }
	if (layout.sections.length > MAX_PLUGIN_CATALOG_SECTIONS) {
		return {
			ok: false,
			error: `Plugin catalog layout exceeds ${MAX_PLUGIN_CATALOG_SECTIONS} sections`,
		}
	}
	let totalNodes = 0
	const sections: NonNullable<PluginCatalogLayoutInput['sections']>[number][] = []
	for (const [index, value] of layout.sections.entries()) {
		const section = readRpcRecord(value)
		if (!section || !hasExactKeys(section, ['sectionId', 'name', 'nodes'])) {
			return { ok: false, error: `sections[${index}] must be a closed section object` }
		}
		const sectionId = boundedRpcText(section.sectionId, MAX_PLUGIN_CATALOG_SECTION_ID)
		const name = boundedRpcText(section.name, 16_384)
		if (!sectionId || !name || !Array.isArray(section.nodes)) {
			return { ok: false, error: `sections[${index}] has invalid fields` }
		}
		totalNodes += section.nodes.length
		if (totalNodes > MAX_PLUGIN_CATALOG_NODES) {
			return {
				ok: false,
				error: `Plugin catalog layout exceeds ${MAX_PLUGIN_CATALOG_NODES} total nodes`,
			}
		}
		const nodes: PluginNodeAddress[] = []
		for (const [nodeIndex, rawNode] of section.nodes.entries()) {
			const node = parseRpcNode(rawNode)
			if (!node) {
				return {
					ok: false,
					error: `sections[${index}].nodes[${nodeIndex}] is invalid`,
				}
			}
			nodes.push(node)
		}
		sections.push(Object.freeze({ sectionId, name, nodes: Object.freeze(nodes) }))
	}
	return {
		ok: true,
		value: Object.freeze({ sections: Object.freeze(sections) }),
	}
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(record)
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(record, key))
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
	return Object.keys(record).every((key) => allowed.includes(key))
}

function boundedRpcText(input: unknown, maxLength: number): string | undefined {
	if (typeof input !== 'string') return undefined
	const value = input.trim()
	return value && value.length <= maxLength ? value : undefined
}

function parseRpcNode(input: unknown): PluginNodeAddress | undefined {
	try {
		return parsePluginNodeAddress(input)
	} catch {
		return undefined
	}
}

function parseRpcDefinition(input: unknown): PluginDefinitionAddress | undefined {
	try {
		return parsePluginDefinitionAddress(input)
	} catch {
		return undefined
	}
}

function parseRpcNullableNode(
	input: unknown,
): Readonly<{ ok: true; value: PluginNodeAddress | null }> | Readonly<{ ok: false }> {
	if (input === null) return { ok: true, value: null }
	const value = parseRpcNode(input)
	return value ? { ok: true, value } : { ok: false }
}

function outboundHttpOwner(input: unknown): PluginNodeAddress | null {
	const parsed = parseRpcNullableNode(input)
	if (!parsed.ok) throw new TypeError('Invalid outbound HTTP Plugin node address')
	return parsed.value
}

function parseRpcForkSelection(input: unknown):
	| Readonly<{
			ok: true
			value?: Readonly<{
				consumer: PluginNodeAddress
				requirement: PluginDefinitionAddress
			}>
	  }>
	| Readonly<{ ok: false }> {
	if (input === undefined) return { ok: true }
	const record = readRpcRecord(input)
	const consumer = parseRpcNode(record?.consumer)
	const requirement = parseRpcDefinition(record?.requirement)
	if (!record || !hasExactKeys(record, ['consumer', 'requirement']) || !consumer || !requirement) {
		return { ok: false }
	}
	return {
		ok: true,
		value: Object.freeze({ consumer, requirement }),
	}
}

function invalidConfigInput(message: string): ConfigResult {
	return { ok: false, code: 'invalid_input', state: 'unchanged', message }
}

function invalidPolicyInput(message: string): PolicyResult {
	return {
		ok: false,
		code: 'invalid_input',
		state: 'unchanged',
		persistence: { status: 'unchanged' },
		message,
	}
}

function parseManagedInputOptions(
	input: unknown,
	fork = false,
): { ok: true; value: ForkMutationOptions } | { ok: false } {
	if (input === undefined) return { ok: true, value: {} }
	const record = readRpcRecord(input)
	const keys = fork
		? ['expectedManagedRevision', 'expectedConfigManagedRevision']
		: ['expectedManagedRevision']
	if (!record || !hasOnlyKeys(record, keys)) return { ok: false }
	for (const key of keys) {
		const revision = record[key]
		if (revision !== undefined && (typeof revision !== 'string' || revision.length === 0))
			return { ok: false }
	}
	return { ok: true, value: record as ForkMutationOptions }
}

function invalidDependencyInput(message: string): {
	ok: false
	code: 'invalid_input'
	state: 'unchanged'
	error: string
} {
	return { ok: false, code: 'invalid_input', state: 'unchanged', error: message }
}

function unavailableConsumerRequirementsQuery(error: unknown): {
	ok: false
	code: 'consumer_unavailable'
	state: 'unchanged'
	error: string
} {
	if (error instanceof PluginNodeUnavailableError) {
		return {
			ok: false,
			code: 'consumer_unavailable',
			state: 'unchanged',
			error: error.message,
		}
	}
	throw error
}

function unavailableProviderPolicyQuery(error: unknown): {
	ok: false
	code: 'provider_policy_unavailable'
	state: 'unchanged'
	error: string
} {
	if (error instanceof PluginNodeUnavailableError) {
		return {
			ok: false,
			code: 'provider_policy_unavailable',
			state: 'unchanged',
			error: error.message,
		}
	}
	throw error
}

/** Snapshots coalesce while a client is slow; history is route-owned, never queued per connection. */
class RuntimeUpdateSubscription<T> extends RpcTarget {
	private readonly close = () => this[Symbol.dispose]()
	private readonly observer: RpcStub<(snapshot: unknown) => Promise<void>>
	private unsubscribe: () => void = () => {}
	private pending: T | undefined
	private active = true
	private draining = false

	constructor(
		observer: RpcStub<(snapshot: unknown) => Promise<void>>,
		private readonly signal: AbortSignal | undefined,
		subscribe: (notify: (snapshot: T) => void) => () => void,
	) {
		super()
		if (typeof observer !== 'function' || typeof observer.dup !== 'function')
			throw new TypeError('Update observer must be an RPC callback')
		this.observer = observer.dup()
		try {
			const unsubscribe = subscribe((snapshot) => this.#enqueue(snapshot))
			if (!this.active) {
				unsubscribe()
				return
			}
			this.unsubscribe = unsubscribe
			signal?.addEventListener('abort', this.close, { once: true })
			if (signal?.aborted) this.close()
		} catch (error) {
			this[Symbol.dispose]()
			throw error
		}
	}

	[Symbol.dispose](): void {
		if (!this.active) return
		this.active = false
		this.pending = undefined
		this.signal?.removeEventListener('abort', this.close)
		this.unsubscribe()
		this.observer[Symbol.dispose]()
	}

	#enqueue(snapshot: T): void {
		if (!this.active) return
		this.pending = snapshot
		if (!this.draining) void this.#drain()
	}

	async #drain(): Promise<void> {
		this.draining = true
		try {
			while (this.active && this.pending !== undefined) {
				const snapshot = this.pending
				this.pending = undefined
				using result = this.observer(snapshot)
				await result
			}
		} catch {
			this[Symbol.dispose]()
		} finally {
			this.draining = false
		}
	}
}
