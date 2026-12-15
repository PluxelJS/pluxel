import { useQuery, useQueryClient } from '@tanstack/react-query'

import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { managementQueryKeys, refetchManagementQuery } from '../managementQuery'
import type { PluginCatalogSnapshot } from '@pluxel/services/management/client'

export type PluginOverviewSnapshot = Readonly<{
	hasSnapshot: boolean
	overview: PluginCatalogSnapshot | null
	isLoading: boolean
	isStale: boolean
	error?: string
	refetch: () => Promise<void>
}>

export function usePluginOverview(): PluginOverviewSnapshot {
	const client = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const query = useQuery({
		queryKey: managementQueryKeys.pluginOverview(),
		queryFn: () => client.catalog.snapshot(),
	})

	return {
		hasSnapshot: query.data !== undefined,
		overview: query.data ?? null,
		isLoading: query.isPending,
		isStale: query.isFetching && query.data !== undefined,
		...(query.error ? { error: runtimeErrorMessage(query.error, '无法读取插件概览') } : {}),
		refetch: async () => {
			await refetchManagementQuery(queryClient, managementQueryKeys.pluginOverview())
		},
	}
}
