import {
	pluginDefinitionIndexKey,
	pluginNodeIndexKey,
	type PluginDefinitionAddress,
	type PluginForkNodeAddress,
	type PluginNodeAddress,
} from '@pluxel/core'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
	runtimeErrorMessage,
	useRuntimeManagementClient,
	type PluginConsumerRequirementState,
} from '../../../runtime'
import { usePluginScope } from './context'
import { usePluginOverview } from '../pluginOverview'
import { readPluginPolicyTarget } from '../pluginOverviewModel'
import {
	managementQueryKeys,
	refreshDependencyQueries,
	refetchManagementQuery,
} from '../../managementQuery'

export const FOLLOW_DEFAULT_VALUE = 'follow-default'
const PROVIDER_VALUE_PREFIX = 'provider:'

export function providerOptionDisplayName(
	option: PluginConsumerRequirementState['options'][number],
): string {
	return option.address.variant === 'fork'
		? `${option.displayName} / ${option.address.forkId}`
		: option.displayName
}

export function providerAddressDisplayName(
	address: PluginNodeAddress | null,
	options: readonly PluginConsumerRequirementState['options'][number][],
): string {
	if (!address) return '未解析'
	const option = options.find(
		(candidate) => pluginNodeIndexKey(candidate.address) === pluginNodeIndexKey(address),
	)
	if (option) return providerOptionDisplayName(option)
	return address.variant === 'fork'
		? `${address.definition.exportName} / ${address.forkId}`
		: address.definition.exportName
}

export function isConsumerOverrideConfigurable(row: PluginConsumerRequirementState): boolean {
	return row.kind === 'abstract' || row.options.length > 1 || row.consumerOverride !== null
}

export function buildConsumerOverrideSelection(row: PluginConsumerRequirementState) {
	const optionEntries = row.options.map((option) => ({
		option,
		value: `${PROVIDER_VALUE_PREFIX}${pluginNodeIndexKey(option.address)}`,
	}))
	const optionsByValue = new Map(optionEntries.map(({ option, value }) => [value, option]))
	const overrideValue = row.consumerOverride
		? `${PROVIDER_VALUE_PREFIX}${pluginNodeIndexKey(row.consumerOverride)}`
		: FOLLOW_DEFAULT_VALUE
	const unavailableOverride =
		row.consumerOverride && !optionsByValue.has(overrideValue)
			? {
					value: overrideValue,
					label: `${providerAddressDisplayName(row.consumerOverride, row.options)}（当前不可选）`,
					disabled: true,
				}
			: null
	const defaultLabel = row.kind === 'abstract' ? '跟随全局默认' : '默认实例'
	const inheritedProviderLabel = providerAddressDisplayName(row.inheritedProvider, row.options)
	return Object.freeze({
		data: Object.freeze([
			{
				value: FOLLOW_DEFAULT_VALUE,
				label: row.inheritedProvider
					? `${defaultLabel} · ${inheritedProviderLabel}`
					: `${defaultLabel} · 未解析`,
				disabled: false,
			},
			...optionEntries.map(({ option, value }) => ({
				value,
				label:
					option.availability === 'available'
						? providerOptionDisplayName(option)
						: `${providerOptionDisplayName(option)}（当前不可用）`,
				disabled: option.availability === 'unavailable',
			})),
			...(unavailableOverride ? [unavailableOverride] : []),
		]),
		value: overrideValue,
		providerFor(value: string): PluginNodeAddress | null | undefined {
			if (value === FOLLOW_DEFAULT_VALUE) return null
			if (value === overrideValue && row.consumerOverride) return row.consumerOverride
			return optionsByValue.get(value)?.address
		},
	})
}

export function usePluginDependencyControls() {
	const {
		status: { address: owner },
		refetch,
	} = usePluginScope()
	const deploymentPolicy = usePluginOverview().overview?.policy
	const overridePolicy = useCallback(
		(requirement: PluginDefinitionAddress) =>
			readPluginPolicyTarget(deploymentPolicy, {
				field: 'dependencyOverrides',
				consumer: owner,
				token: requirement,
			}),
		[owner, deploymentPolicy],
	)
	const forkPolicy = useCallback(
		(node: PluginForkNodeAddress) =>
			readPluginPolicyTarget(deploymentPolicy, { field: 'forks', node }),
		[deploymentPolicy],
	)
	const management = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const ownerKey = pluginNodeIndexKey(owner)
	const configStateQuery = useQuery({
		queryKey: managementQueryKeys.configState(),
		queryFn: () => management.deployment.status(),
	})
	const canRemoveFork = useCallback(
		(fork: PluginForkNodeAddress) =>
			configStateQuery.data?.readonly === false && forkPolicy(fork)?.canWrite === true,
		[configStateQuery.data, forkPolicy],
	)
	const requirementsQuery = useQuery<readonly PluginConsumerRequirementState[]>({
		queryKey: managementQueryKeys.consumerRequirements(owner),
		queryFn: async () => {
			const result = await management.dependencies.inspectConsumerRequirements(owner)
			if (result.ok === false) throw new Error(result.error)
			return result.items
		},
	})
	const [pendingKeys, setPendingKeys] = useState(() => new Set<string>())
	const pendingKeysRef = useRef(new Set<string>())
	const mountedRef = useRef(false)

	useEffect(() => {
		mountedRef.current = true
		return () => {
			mountedRef.current = false
		}
	}, [])

	const refreshAll = useCallback(async () => {
		await Promise.all([
			refreshDependencyQueries(queryClient),
			refetchManagementQuery(queryClient, managementQueryKeys.configState()),
			refetch(),
		])
	}, [refetch, queryClient])

	const runPending = useCallback(
		async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
			if (pendingKeysRef.current.has(key)) throw new Error('该依赖操作正在执行')
			pendingKeysRef.current.add(key)
			setPendingKeys(new Set(pendingKeysRef.current))
			try {
				return await operation()
			} finally {
				pendingKeysRef.current.delete(key)
				if (mountedRef.current) setPendingKeys(new Set(pendingKeysRef.current))
			}
		},
		[],
	)

	const setConsumerOverride = useCallback(
		async (requirement: PluginDefinitionAddress, provider: PluginNodeAddress | null) =>
			await runPending(
				`${ownerKey}:consumer-override:${pluginDefinitionIndexKey(requirement)}`,
				async () => {
					try {
						if (!deploymentPolicy) throw new Error('运行策略尚未加载')
						if (!overridePolicy(requirement)?.canWrite)
							throw new Error('当前依赖选择由宿主策略控制')
						const result = await management.dependencies.setConsumerOverride(
							{
								consumer: owner,
								requirement,
								provider,
							},
							{ expectedManagedRevision: deploymentPolicy.managedRevision },
						)
						if (result.ok || result.state === 'unknown' || result.code === 'revision_conflict')
							await refreshAll()
						return result
					} catch (error) {
						await refreshAll()
						throw error
					}
				},
			),
		[
			management.dependencies,
			owner,
			ownerKey,
			overridePolicy,
			refreshAll,
			runPending,
			deploymentPolicy,
		],
	)

	const createFork = useCallback(
		async (
			base: PluginNodeAddress,
			forkId: string,
			requirement: PluginDefinitionAddress,
			config?: Readonly<Record<string, unknown>>,
		) =>
			await runPending(
				`${ownerKey}:fork-create:${pluginDefinitionIndexKey(requirement)}`,
				async () => {
					try {
						if (!deploymentPolicy) throw new Error('运行策略尚未加载')
						const fork = { definition: base.definition, variant: 'fork' as const, forkId }
						if (!forkPolicy(fork)?.canWrite || !overridePolicy(requirement)?.canWrite)
							throw new Error('当前 Fork 或依赖选择由宿主策略控制')
						if (config && !configStateQuery.data) throw new Error('配置基线尚未加载')
						const configState = config && (await management.deployment.status(fork))
						const result = await management.forks.ensure(
							{
								fork,
								...(config && { config }),
								selectFor: { consumer: owner, token: requirement },
							},
							{
								expectedManagedRevision: deploymentPolicy.managedRevision,
								...(configState && {
									expectedConfigManagedRevision: configState.managedRevision,
								}),
							},
						)
						if (
							result.ok ||
							result.state === 'unknown' ||
							result.code === 'policy_revision_conflict' ||
							result.code === 'config_revision_conflict'
						)
							await refreshAll()
						return result
					} catch (error) {
						await refreshAll()
						throw error
					}
				},
			),
		[
			configStateQuery.data,
			forkPolicy,
			management.deployment,
			management.forks,
			owner,
			ownerKey,
			overridePolicy,
			refreshAll,
			runPending,
			deploymentPolicy,
		],
	)

	const removeFork = useCallback(
		async (fork: Extract<PluginNodeAddress, { variant: 'fork' }>) =>
			await runPending(`${ownerKey}:fork-remove:${pluginNodeIndexKey(fork)}`, async () => {
				try {
					if (!deploymentPolicy || !canRemoveFork(fork))
						throw new Error('当前宿主的 Fork 策略或配置只读或尚未加载')
					const configState = await management.deployment.status(fork)
					const result = await management.forks.remove(fork, {
						expectedManagedRevision: deploymentPolicy.managedRevision,
						expectedConfigManagedRevision: configState.managedRevision,
					})
					if (
						result.ok ||
						result.code === 'persistence_failed' ||
						result.code === 'policy_revision_conflict' ||
						result.code === 'config_revision_conflict'
					) {
						await refreshAll()
					}
					return result
				} catch (error) {
					await refreshAll()
					throw error
				}
			}),
		[
			canRemoveFork,
			deploymentPolicy,
			management.deployment,
			management.forks,
			ownerKey,
			refreshAll,
			runPending,
		],
	)

	const requirements = requirementsQuery.data ?? null
	const byRequirement = useMemo(
		() =>
			new Map(
				(requirements ?? []).map(
					(requirement) =>
						[pluginDefinitionIndexKey(requirement.requirement), requirement] as const,
				),
			),
		[requirements],
	)

	return {
		canRemoveFork,
		overridePolicy,
		forkPolicy,
		requirements,
		byRequirement,
		isLoading: requirementsQuery.isPending,
		error: requirementsQuery.error
			? runtimeErrorMessage(requirementsQuery.error, '无法读取依赖实现')
			: undefined,
		refresh: refreshAll,
		isConsumerOverridePending(requirement: PluginDefinitionAddress): boolean {
			return pendingKeys.has(
				`${ownerKey}:consumer-override:${pluginDefinitionIndexKey(requirement)}`,
			)
		},
		isCreateForkPending(requirement: PluginDefinitionAddress): boolean {
			return pendingKeys.has(`${ownerKey}:fork-create:${pluginDefinitionIndexKey(requirement)}`)
		},
		isRemoveForkPending(fork: PluginNodeAddress): boolean {
			return pendingKeys.has(`${ownerKey}:fork-remove:${pluginNodeIndexKey(fork)}`)
		},
		setConsumerOverride,
		createFork,
		removeFork,
	}
}
