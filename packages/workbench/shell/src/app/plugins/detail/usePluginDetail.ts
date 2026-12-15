import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { usePluginDependencyGraph } from '../pluginDependencyGraph'
import { selectPluginDependencyDetail } from '../pluginDependencyGraphSelectors'
import { usePluginOverview } from '../pluginOverview'
import { findPluginByRoute } from '../pluginOverviewModel'
import { refreshPluginReadModels } from '../pluginReadModels'

export function usePluginDetail(pluginRoute: string) {
	const queryClient = useQueryClient()
	const overviewState = usePluginOverview()
	const graphState = usePluginDependencyGraph()
	const status = findPluginByRoute(overviewState.overview, pluginRoute)
	const owner = status?.address
	const dependencyDetail = useMemo(
		() =>
			owner && graphState.graph ? selectPluginDependencyDetail(graphState.graph, owner) : null,
		[graphState.graph, owner],
	)
	const loading = overviewState.isLoading || graphState.isLoading
	const error =
		!overviewState.hasSnapshot && overviewState.error
			? new Error(overviewState.error)
			: !graphState.hasSnapshot && graphState.error
				? new Error(graphState.error)
				: null

	const refetch = useCallback(() => refreshPluginReadModels(queryClient), [queryClient])

	return {
		status,
		hasStatusSnapshot: overviewState.hasSnapshot,
		dependencyGraph: {
			detail: dependencyDetail,
			isLoading: graphState.isLoading,
			isStale: graphState.isStale,
			...(graphState.error === undefined ? {} : { error: graphState.error }),
		},
		error,
		loading,
		refetch,
	}
}
