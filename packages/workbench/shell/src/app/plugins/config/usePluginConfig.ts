import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import type { ConfigRevisionNotice } from '@pluxel/host/internal'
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
function matchesRevision(
	snapshot: PluginConfigSnapshot | null | undefined,
	notice: ConfigRevisionNotice,
): snapshot is ConfigResultOk {
	return (
		!notice.forceRefresh &&
		snapshot?.ok === true &&
		snapshot.managedRevision === notice.managedRevision &&
		snapshot.desiredRevision === notice.desiredRevision &&
		snapshot.appliedRevision === notice.appliedRevision
	)
}

/** A confirmed write can have been superseded before an editor handles its receipt. */
export function isCurrentConfigWrite(
	queryClient: QueryClient,
	owner: PluginNodeAddress,
	result: ConfigResultOk,
) {
	const current = queryClient.getQueryData<PluginConfigSnapshot | null>(
		managementQueryKeys.pluginSavedConfig(owner),
	)
	return current?.ok === true && current.managedRevision === result.managedRevision
}

export async function writePluginConfig(
	queryClient: QueryClient,
	owner: PluginNodeAddress,
	request: () => Promise<ConfigResult>,
): Promise<ConfigResult> {
	const queryKey = managementQueryKeys.pluginSavedConfig(owner)
	const filter = { queryKey, exact: true }
	const cache = queryClient.getQueryCache()
	const before = cache.find<PluginConfigSnapshot | null>(filter)
	const baseline = before?.state.data
	const pendingRead = before?.promise
	let result: ConfigResult
	try {
		result = await request()
	} catch (cause) {
		await refreshAfterUncertainWrite(queryClient, owner)
		throw cause
	}
	if (result.ok) {
		const query = cache.find<PluginConfigSnapshot | null>(filter)
		const current = query?.state.data
		// Managed revisions are opaque. A different observation made during this write
		// may already be newer than its receipt, including another adoption attempt.
		const diverged =
			current !== baseline &&
			(!matchesRevision(current, result) ||
				current.application !== result.application ||
				current.applyFailure?.code !== result.applyFailure?.code ||
				current.applyFailure?.message !== result.applyFailure?.message)
		const concurrentRead = query?.promise && query.promise !== pendingRead
		if (!diverged) {
			void queryClient.cancelQueries(filter)
			queryClient.setQueryData(queryKey, result)
		}
		// Follow-up reads never change the outcome of an acknowledged mutation.
		void Promise.allSettled([
			queryClient.invalidateQueries({ queryKey: managementQueryKeys.configState(), exact: true }),
			refreshPluginReadModels(queryClient),
		])
		if (diverged || concurrentRead)
			await Promise.allSettled([refreshPluginConfig(queryClient, owner)])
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
	})
	// A new locale has no query data after its first failed read. Keep the displayed
	// sections for this owner and client only, clearing them immediately on any switch.
	const ownerKey = owner && pluginNodeIndexKey(owner)
	const [displayed, setDisplayed] = useState<
		| {
				client: RuntimeManagementClient
				ownerKey: string
				sections: PluginConfigData['sections']
		  }
		| undefined
	>(undefined)
	if (ownerKey && presentation.data) {
		if (
			displayed?.client !== client ||
			displayed.ownerKey !== ownerKey ||
			displayed.sections !== presentation.data
		) {
			setDisplayed({ client, ownerKey, sections: presentation.data })
		}
	} else if (
		displayed !== undefined &&
		(displayed.client !== client || displayed.ownerKey !== ownerKey)
	) {
		setDisplayed(undefined)
	}
	const sections =
		presentation.data ??
		(displayed?.client === client && displayed.ownerKey === ownerKey
			? displayed.sections
			: undefined)
	const saved = useQuery({
		queryKey: owner
			? managementQueryKeys.pluginSavedConfig(owner)
			: [...managementQueryKeys.pluginSavedConfigs(), 'inactive'],
		queryFn: () => readConfig(client, requireOwner(owner)),
		enabled: owner !== undefined,
	})
	const hasConfig = Boolean(saved.data)
	const ownerRef = useRef(owner)
	useLayoutEffect(() => {
		ownerRef.current = owner
	})
	useEffect(() => {
		const target = ownerRef.current
		if (!ownerKey || !target || !hasConfig) return
		const node: PluginNodeAddress = target
		let active = true
		let subscription: Disposable | undefined
		async function subscribe() {
			try {
				const handle = await client.config.follow(node, async (notice) => {
					if (!active) return
					const current = queryClient.getQueryData<PluginConfigSnapshot>(
						managementQueryKeys.pluginSavedConfig(node),
					)
					if (matchesRevision(current, notice)) return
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
	}, [client, queryClient, ownerKey, hasConfig])
	const error = presentation.error ?? saved.error
	const snapshot = saved.data
	const data = sections && snapshot !== undefined ? { sections, snapshot } : undefined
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
