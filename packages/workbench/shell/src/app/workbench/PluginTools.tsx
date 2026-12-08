import { m } from '#i18n'
import { Button, Group, Stack, Text } from '@mantine/core'
import { formatPluginNodeRoute } from '@pluxel/core'
import { IconTerminal2 } from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { useSyncExternalStore } from 'react'
import { EmptyState, ErrorState } from '../../components'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { PluginScopeProvider } from '../plugins/detail/context'
import { usePluginDetail } from '../plugins/detail/usePluginDetail'
import { PluginRuntimeSummaryCard } from '../plugins/detail/cards/PluginRuntimeSummaryCard'
import { PluginDependencyDetailCard } from '../plugins/detail/cards/PluginDependencyDetailCard'
import { LogPolicyPopover } from '../log_viewer/LogPolicyPopover'
import { PluginPanelDirectory } from './PluginPanelDirectory'
import { useWorkspaceSession } from './workspaceContext'

export function PluginTool() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	const activeId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	const visible = useWorkbenchState(session.workbench, () =>
		session.isToolVisible('plugin-inspector'),
	)
	const owner = activeId ? session.documents.get(activeId)?.plugin : undefined
	if (!visible || !session.activeWorkspace()) return null
	if (!owner)
		return (
			<EmptyState
				title={m['plugin.inspectorEmptyTitle']({}, opts)}
				description={m['plugin.inspectorEmptyDesc']({}, opts)}
			/>
		)
	const route = formatPluginNodeRoute(owner)
	return <PluginToolContent key={route} pluginRoute={route} />
}

function PluginToolContent({ pluginRoute }: { pluginRoute: string }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	const { detail, statusEntry, dependencyGraph, loading, error, refetch } =
		usePluginDetail(pluginRoute)
	if (!detail || !statusEntry) {
		if (error)
			return (
				<ErrorState
					title={m['plugin.inspectorLoadError']({}, opts)}
					message={error.message}
					onRetry={() => void refetch()}
				/>
			)
		return (
			<EmptyState
				title={
					loading
						? m['plugin.inspectorLoading']({}, opts)
						: m['plugin.inspectorUnavailable']({}, opts)
				}
				description={pluginRoute}
			/>
		)
	}
	return (
		<PluginScopeProvider
			value={{
				owner: detail.address,
				pluginRoute,
				pluginLabel: detail.label,
				description: detail.desc,
				status: statusEntry,
				dependencyGraph,
				refetch,
			}}
		>
			<section
				className="plx-plugin-tool plx-plugin-tool--inspector"
				aria-label={m['plugin.inspectorAria']({}, opts)}
			>
				<Group gap="xs" justify="space-between" wrap="nowrap" className="plx-plugin-tool__heading">
					<Text
						size="xs"
						fw={600}
						truncate="end"
						title={pluginRoute}
						style={{ minWidth: 0, flex: 1 }}
					>
						{detail.label}
					</Text>
					<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
						<LogPolicyPopover owner={detail.address} />
						<Button
							size="compact-xs"
							variant="subtle"
							color="gray"
							leftSection={<IconTerminal2 size={12} />}
							onClick={() =>
								void session
									.openConsoleLogs('plugin')
									.catch((cause: unknown) => session.report(cause))
							}
						>
							{m['plugin.inspectorOpenConsoleLogs']({}, opts)}
						</Button>
					</Group>
				</Group>
				<Stack gap="xs" p="var(--plx-panel-padding)" className="plx-plugin-tool__scroll">
					<PluginRuntimeSummaryCard status={statusEntry} description={detail.desc} />
					<PluginDependencyDetailCard />
					<PluginPanelDirectory />
				</Stack>
			</section>
		</PluginScopeProvider>
	)
}
