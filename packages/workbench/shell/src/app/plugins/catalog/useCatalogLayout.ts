import { useMemo } from 'react'
import type {
	PluginCatalogSnapshot,
	PluginCatalogLayoutInput,
	PluginCatalogLayoutMutationResult,
} from '@pluxel/services/management/client'
import { formatPluginNodeRoute } from '@pluxel/core'
import {
	useMutation,
	useMutationState,
	useQueryClient,
	type MutationState,
} from '@tanstack/react-query'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../../runtime'
import { managementQueryKeys, refetchManagementQuery } from '../../managementQuery'
import { notifyAndRecord } from '../../notifications/notifyBridge'
import { catalogGroups } from './catalogOverview'
import type { GroupConfig, PluginStatuses } from './organizer/types'

const mutationKey = ['management', 'plugins', 'catalog-layout'] as const
const queryKey = managementQueryKeys.pluginOverview()

// Both commands replace the whole layout. Keep the queue and its latest draft with the
// management session: hiding the navigation panel unmounts its entire React subtree.
export function useCatalogLayout(statuses: PluginStatuses) {
	const queryClient = useQueryClient()
	const { catalog } = useRuntimeManagementClient()
	const pending = useMutationState<
		MutationState<PluginCatalogLayoutMutationResult, Error, PluginCatalogLayoutInput>
	>({
		filters: { mutationKey, exact: true, status: 'pending' },
	})
	const { mutate } = useMutation({
		mutationKey,
		scope: { id: 'management:catalog-layout' },
		mutationFn: (input: PluginCatalogLayoutInput) => catalog.updateLayout(input),
		onSuccess: async (result) => {
			if (result.ok === false) {
				const unknown = result.state === 'unknown'
				notifyAndRecord({
					title: unknown ? '分组保存结果待核对' : '分组修改被拒绝',
					message: result.error,
					color: unknown ? 'yellow' : 'red',
					diagnosticText: JSON.stringify(result, null, 2),
				})
				if (unknown) await refetchManagementQuery(queryClient, queryKey)
				return
			}

			// Fence any read started before the acknowledgement. A new plugin may have
			// appeared since this catalog snapshot; never splice unknown nodes into it.
			await queryClient.cancelQueries({ queryKey, exact: true })
			const committed = queryClient.setQueryData<PluginCatalogSnapshot>(queryKey, (current) => {
				if (!current) return
				const known = new Set(current.plugins.map(({ route }) => route))
				if (
					result.sections.some(({ nodes }) =>
						nodes.some((node) => !known.has(formatPluginNodeRoute(node))),
					)
				)
					return
				return { ...current, sections: result.sections }
			})
			if (!committed || queryClient.isMutating({ mutationKey, exact: true }) === 1)
				await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'all' })
		},
		onError: async (error) => {
			notifyAndRecord({
				title: '分组保存结果待核对',
				message: runtimeErrorMessage(error),
				color: 'yellow',
			})
			await refetchManagementQuery(queryClient, queryKey)
		},
	})
	// Capture the submitted addresses now, before the command can wait behind another write.
	const save = (groups: GroupConfig[] | null) => {
		if (groups === null) return mutate({ sections: null })
		try {
			const sections = groups.map(({ groupId, name, pluginIds }) => ({
				sectionId: groupId,
				name,
				nodes: pluginIds.map((id) => {
					const status = statuses[id]
					if (!status) throw new Error(`插件已不在当前目录中：${id}`)
					return status.address
				}),
			}))
			mutate({ sections })
		} catch (error) {
			notifyAndRecord({ title: '分组未提交', message: runtimeErrorMessage(error), color: 'red' })
		}
	}
	const submitted = pending.at(-1)?.variables?.sections
	const draft = useMemo(() => submitted && catalogGroups(submitted), [submitted])
	return { save, draft }
}
