import { useEffect } from 'react'
import { keepPreviousData, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { type PluginNodeAddress } from '@pluxel/core'
import type {
	ConfigPresentationPlan,
	ConfigResult,
	ConfigResultOk,
	ConfigResultErr,
} from '@pluxel/services/management/client'
import { useRuntimeManagementClient, type RuntimeManagementClient } from '../../../runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { managementQueryKeys, refetchManagementQuery } from '../../managementQuery'
import { refreshPluginReadModels } from '../pluginReadModels'

export type PluginConfigSection = ConfigPresentationPlan['sections'][number]
export type PluginConfigSnapshot =
	| ConfigResultOk
	| Extract<ConfigResultErr, { code: 'validation_failed' }>
export type PluginConfigData = {
	sections: readonly PluginConfigSection[]
	snapshot: PluginConfigSnapshot | null
}
export type PluginConfigState = {
	data?: PluginConfigData
	loading: boolean
	error?: Error
	refetch: () => Promise<void>
}

async function readPresentation(
	client: RuntimeManagementClient,
	owner: PluginNodeAddress,
	locale?: string,
): Promise<readonly PluginConfigSection[]> {
	const result = await client.config.presentation(owner, locale ? { locale } : undefined)
	if (!result.ok) {
		if (result.code === 'presentation_not_found') return []
		throw new Error(result.message ?? result.code)
	}
	return result.plan.sections
}
async function readConfig(
	client: RuntimeManagementClient,
	owner: PluginNodeAddress,
): Promise<PluginConfigSnapshot | null> {
	const result = await client.config.get(owner)
	if (!result.ok) {
		if (result.code === 'config_not_found') return null
		if (result.code === 'validation_failed') return result
		throw new Error(result.message)
	}
	return result
}
/** Edits and adoption retries publish their confirmed receipt immediately. Only ambiguous outcomes and conflicts need a reread. */
export async function writePluginConfig(
	queryClient: QueryClient,
	owner: PluginNodeAddress,
	request: () => Promise<ConfigResult>,
): Promise<ConfigResult> {
	let result: ConfigResult
	try {
		result = await request()
	} catch (cause) {
		await refreshAfterUncertainWrite(queryClient, owner)
		throw cause
	}
	if (result.ok) {
		const queryKey = managementQueryKeys.pluginSavedConfig(owner)
		// A read started before the write must not replace its receipt when it completes.
		void queryClient.cancelQueries({ queryKey, exact: true })
		queryClient.setQueryData(queryKey, result)
		// Follow-up reads never change the outcome of an acknowledged mutation.
		void Promise.allSettled([
			queryClient.invalidateQueries({ queryKey: managementQueryKeys.configState(), exact: true }),
			refreshPluginReadModels(queryClient),
		])
	} else if (result.state === 'unknown' || result.code === 'revision_conflict') {
		await refreshAfterUncertainWrite(queryClient, owner)
	}
	return result
}

async function refreshAfterUncertainWrite(queryClient: QueryClient, owner: PluginNodeAddress) {
	await Promise.allSettled([
		refreshPluginConfig(queryClient, owner),
		refreshPluginReadModels(queryClient),
		queryClient.invalidateQueries({ queryKey: managementQueryKeys.configState(), exact: true }),
	])
}

export async function refreshPluginConfig(
	queryClient: QueryClient,
	owner: PluginNodeAddress,
): Promise<void> {
	await refetchManagementQuery(queryClient, managementQueryKeys.pluginSavedConfig(owner))
}
export function usePluginConfig(owner: PluginNodeAddress | undefined): PluginConfigState {
	const client = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const locale = useOptionalAppLocale()
	const presentation = useQuery({
		queryKey: owner
			? managementQueryKeys.pluginConfigPresentation(owner, locale)
			: [...managementQueryKeys.pluginConfigPresentations(), 'inactive'],
		queryFn: () => readPresentation(client, requireOwner(owner), locale),
		enabled: owner !== undefined,
		staleTime: Number.POSITIVE_INFINITY,
		placeholderData: keepPreviousData,
	})
	const saved = useQuery({
		queryKey: owner
			? managementQueryKeys.pluginSavedConfig(owner)
			: [...managementQueryKeys.pluginSavedConfigs(), 'inactive'],
		queryFn: () => readConfig(client, requireOwner(owner)),
		enabled: owner !== undefined,
	})
	const hasConfig = Boolean(saved.data)
	useEffect(() => {
		if (!owner || !hasConfig) return
		let active = true
		let subscription: Disposable | undefined
		const node = owner
		async function subscribe() {
			try {
				const handle = await client.config.follow(node, async (notice) => {
					if (!active) return
					const current = queryClient.getQueryData<PluginConfigSnapshot>(
						managementQueryKeys.pluginSavedConfig(node),
					)
					if (
						!notice.forceRefresh &&
						current?.ok &&
						current.managedRevision === notice.managedRevision &&
						current.desiredRevision === notice.desiredRevision &&
						current.appliedRevision === notice.appliedRevision
					)
						return
					await refreshPluginConfig(queryClient, node)
				})
				if (active) subscription = handle
				else handle[Symbol.dispose]()
			} catch {
				// Disconnected sessions can refresh on reconnect or explicitly.
			}
		}
		void subscribe()
		return () => {
			active = false
			subscription?.[Symbol.dispose]()
		}
	}, [client, queryClient, owner, hasConfig])
	const error = presentation.error ?? saved.error
	const snapshot = saved.data
	const data =
		presentation.data && snapshot !== undefined
			? { sections: presentation.data, snapshot }
			: undefined
	return {
		...(data ? { data } : {}),
		loading: owner !== undefined && (presentation.isPending || saved.isPending),
		...(error ? { error: error instanceof Error ? error : new Error('加载失败') } : {}),
		refetch: async () => {
			if (!owner) return
			await Promise.all([
				refetchManagementQuery(
					queryClient,
					managementQueryKeys.pluginConfigPresentation(owner, locale),
				),
				refreshPluginConfig(queryClient, owner),
			])
		},
	}
}
function requireOwner(owner: PluginNodeAddress | undefined): PluginNodeAddress {
	if (!owner) throw new Error('Plugin config query requires an owner')
	return owner
}
