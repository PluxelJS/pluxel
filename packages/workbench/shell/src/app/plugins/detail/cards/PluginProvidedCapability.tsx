import { m } from '#i18n/messages'
import { Badge, Box, Group, Select, Stack, Text } from '@mantine/core'
import {
	formatPluginDefinitionReference,
	pluginNodeIndexKey,
	type PluginNodeAddress,
} from '@pluxel/core'
import { useCallback, useMemo } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
	runtimeErrorMessage,
	useRuntimeManagementClient,
	type PluginProviderPolicyInfo,
} from '../../../../runtime'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { notifyAndRecord } from '../../../notifications/notifyBridge'
import { usePluginScope } from '../context'
import { usePluginOverview } from '../../pluginOverview'
import { describePluginPolicyTarget, readPluginPolicyTarget } from '../../pluginOverviewModel'
import { managementQueryKeys } from '../../../managementQuery'

export function usePluginProviderPolicy(refresh: () => Promise<void>) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const { address: owner } = usePluginScope().status
	const deploymentPolicy = usePluginOverview().overview?.policy
	const providerPolicy = readPluginPolicyTarget(deploymentPolicy, 'providerDefaults')
	const canChangeDefault = providerPolicy?.canWrite === true
	const ownerKey = pluginNodeIndexKey(owner)
	const management = useRuntimeManagementClient()
	const policyQuery = useQuery<PluginProviderPolicyInfo | null>({
		queryKey: managementQueryKeys.providerPolicy(owner),
		queryFn: async () => {
			const result = await management.dependencies.inspectProviderPolicy(owner)
			if (result.ok === false) throw new Error(result.error)
			return result.value
		},
	})
	const policy = policyQuery.data ?? null
	const loading = policyQuery.isFetching

	const optionsByKey = useMemo(
		() =>
			new Map(
				(policy?.options ?? []).map((option) => [pluginNodeIndexKey(option.address), option]),
			),
		[policy?.options],
	)
	const unavailableSuffix = m['plugin.deps.unavailableSuffix']({}, opts)
	const selectData = useMemo(() => {
		const data = (policy?.options ?? []).map((option) => ({
			value: pluginNodeIndexKey(option.address),
			label:
				option.availability === 'available'
					? option.displayName
					: `${option.displayName}${unavailableSuffix}`,
			disabled: option.availability === 'unavailable',
		}))
		if (policy?.defaultProvider && !optionsByKey.has(pluginNodeIndexKey(policy.defaultProvider))) {
			data.push({
				value: pluginNodeIndexKey(policy.defaultProvider),
				label: `${policy.defaultProvider.definition.exportName}${unavailableSuffix}`,
				disabled: true,
			})
		}
		return data
	}, [optionsByKey, policy?.defaultProvider, policy?.options, unavailableSuffix])

	const updatePolicy = useMutation({
		mutationKey: ['management', 'dependencies', 'set-provider-policy', ownerKey],
		mutationFn: async (provider: PluginNodeAddress | null) => {
			if (!deploymentPolicy) throw new Error(m['plugin.policy.loading']({}, opts))
			const result = await management.dependencies.setProviderPolicyDefault(
				{
					policyOwner: owner,
					provider,
				},
				{ expectedManagedRevision: deploymentPolicy.managedRevision },
			)
			if (result.ok === false) {
				throw new Error(result.error || result.code || m['common.operationFailed']({}, opts))
			}
			return provider
		},
		onSettled: () => refresh(),
		onSuccess: (provider) => {
			notifyAndRecord({
				title: m['plugin.deps.defaultUpdated']({}, opts),
				message: provider
					? (optionsByKey.get(pluginNodeIndexKey(provider))?.displayName ??
						provider.definition.exportName)
					: m['common.notSet']({}, opts),
				color: 'green',
			})
		},
		onError: (error) => {
			notifyAndRecord({
				title: m['plugin.deps.updateFailed']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
		},
	})
	const pending = updatePolicy.isPending

	const handleChange = useCallback(
		(value: string | null) => {
			if (!policy || pending || !canChangeDefault) return
			const provider: PluginNodeAddress | null = value
				? (optionsByKey.get(value)?.address ?? null)
				: null
			if (value && !provider) return
			updatePolicy.mutate(provider)
		},
		[canChangeDefault, optionsByKey, pending, policy, updatePolicy],
	)

	return {
		policy,
		loading,
		pending,
		canChangeDefault,
		providerPolicy,
		selectData,
		handleChange,
		error: policyQuery.error,
	}
}

export function PluginProvidedCapability({
	control,
}: {
	control: ReturnType<typeof usePluginProviderPolicy>
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const {
		policy,
		loading,
		pending,
		canChangeDefault,
		providerPolicy,
		selectData,
		handleChange,
		error,
	} = control
	if (!policy && !loading && !error) return null
	const tokenLabel = policy ? formatPluginDefinitionReference(policy.token) : undefined
	return (
		<section className="plx-pluginDependencyDetail__section">
			<div className="plx-pluginDependencyDetail__sectionHeader">
				<Text component="h3" className="plx-pluginDependencyDetail__sectionTitle">
					{m['plugin.deps.providedTitle']({}, opts)}
				</Text>
			</div>
			{error ? (
				<Text size="xs" c="red">
					{runtimeErrorMessage(error, m['plugin.deps.providedLoadError']({}, opts))}
				</Text>
			) : null}
			{!policy && loading ? (
				<Text size="xs" c="dimmed">
					{m['common.loading']({}, opts)}
				</Text>
			) : null}
			{policy ? (
				<Stack gap="xs">
					<Group gap="xs">
						<Text size="sm" fw={600} title={tokenLabel}>
							{policy.token.exportName}
						</Text>
						{policy.policyOwnerIsDefault ? (
							<Badge color="green" size="xs" radius="sm">
								{m['plugin.deps.globalDefaultProvider']({}, opts)}
							</Badge>
						) : null}
					</Group>
					<Box>
						<Select
							size="xs"
							label={m['plugin.deps.globalDefaultImpl']({}, opts)}
							description={describePluginPolicyTarget(providerPolicy, locale)}
							data={selectData}
							value={policy.defaultProvider ? pluginNodeIndexKey(policy.defaultProvider) : null}
							onChange={handleChange}
							disabled={loading || pending || !canChangeDefault}
							clearable
							searchable
							placeholder={m['common.notSet']({}, opts)}
							nothingFoundMessage={m['common.noOptions']({}, opts)}
						/>
					</Box>
				</Stack>
			) : null}
		</section>
	)
}
