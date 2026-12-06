import { m } from '#i18n'
import { Button, Group, Stack, Text, Tabs } from '@mantine/core'
import { formatPluginNodeRoute, type PluginNodeAddress } from '@pluxel/core'
import { useWorkbenchState } from '@worksplit/react'
import { useState, useSyncExternalStore } from 'react'
import { EmptyState, ErrorState } from '../../components'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogPreview } from '../log_viewer/LogPreview'
import { PluginScopeProvider } from '../plugins/detail/context'
import { usePluginDetail } from '../plugins/detail/usePluginDetail'
import { PluginRuntimeSummaryCard } from '../plugins/detail/cards/PluginRuntimeSummaryCard'
import { PluginDependencyDetailCard } from '../plugins/detail/cards/PluginDependencyDetailCard'
import { LogPolicyPopover } from '../log_viewer/LogPolicyPopover'
import { Actions, TabNode } from 'flexlayout-react'
import { PluginPanelDirectory } from './PluginPanelDirectory'
import { useWorkspaceSession } from './workspaceContext'
import { useWorkbenchNavigation } from './context'
import { buildPluginLogsHref } from '../../workbench/paths'

export function PluginTool() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const session = useWorkspaceSession()
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	const activeId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	const visible = useWorkbenchState(session.workbench, () =>
		session.isToolVisible('plugin-inspector'),
	)
	const selected = useWorkbenchState(session.workbench, () => {
		const node = session.workbench.model.getNodeById('plugin-inspector')
		return node instanceof TabNode && node.getConfig()?.panelView === 'logs' ? 'logs' : 'builtin'
	})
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
	return (
		<Tabs
			value={selected}
			keepMounted={false}
			className="plx-plugin-region"
			onChange={(value) => {
				if (!value) return
				const node = session.workbench.model.getNodeById('plugin-inspector') as TabNode
				void session.workbench
					.dispatch(
						Actions.updateNodeAttributes('plugin-inspector', {
							config: { ...node.getConfig(), panelView: value },
						}),
					)
					.then((result) => session.check(result))
					.catch((error: unknown) => session.report(error))
			}}
		>
			<Tabs.List
				className="plx-plugin-region__tabs"
				aria-label={m['plugin.inspectorTabsAria']({}, opts)}
			>
				<Tabs.Tab value="builtin">{m['plugin.tabInfo']({}, opts)}</Tabs.Tab>
				<Tabs.Tab value="logs">{m['plugin.tabRecentLogs']({}, opts)}</Tabs.Tab>
			</Tabs.List>
			<Tabs.Panel value="builtin" className="plx-plugin-region__content">
				{selected === 'builtin' && <PluginToolContent key={route} pluginRoute={route} />}
			</Tabs.Panel>
			<Tabs.Panel value="logs" className="plx-plugin-region__content">
				{selected === 'logs' && <PluginLogTool key={route} owner={owner} pluginRoute={route} />}
			</Tabs.Panel>
		</Tabs>
	)
}

function PluginToolContent({ pluginRoute }: { pluginRoute: string }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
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
				<Group gap="xs" wrap="wrap" className="plx-plugin-tool__heading">
					<Text size="xs" fw={600} truncate="end" title={pluginRoute} style={{ minWidth: 0 }}>
						{detail.label}
					</Text>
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

function PluginLogTool({ owner, pluginRoute }: { owner: PluginNodeAddress; pluginRoute: string }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const navigation = useWorkbenchNavigation()
	const { detail } = usePluginDetail(pluginRoute)
	const [onlyProblems, setOnlyProblems] = useState(false)
	const label = detail?.label ?? pluginRoute
	return (
		<section className="plx-plugin-tool" aria-label={m['plugin.inspectorLogAria']({}, opts)}>
			<Stack
				gap="xs"
				p="var(--plx-panel-padding)"
				style={{ flexShrink: 0, borderBottom: '1px solid var(--plx-border)' }}
			>
				<Group gap="xs" justify="space-between">
					<Text size="xs" fw={600} truncate title={label} style={{ minWidth: 0, flex: 1 }}>
						{label}
					</Text>
					<LogPolicyPopover owner={owner} />
				</Group>
				<Group justify="space-between" gap="xs" wrap="wrap">
					<Group gap={6}>
						<Text size="xs" c="dimmed">
							{m['plugin.inspectorRecentCount']({}, opts)}
						</Text>
						<Button
							size="compact-xs"
							radius="xl"
							variant={onlyProblems ? 'light' : 'subtle'}
							color={onlyProblems ? 'red' : 'gray'}
							aria-pressed={onlyProblems}
							onClick={() => setOnlyProblems((v) => !v)}
						>
							{m['logs.previewOnlyProblems']({}, opts)}
						</Button>
					</Group>
					<Button
						variant="subtle"
						size="compact-xs"
						onClick={() =>
							navigation.openTab({
								path: buildPluginLogsHref(owner),
								title: m['plugin.logsTabTitle']({ label }, opts),
							})
						}
					>
						{m['plugin.inspectorViewFullLogs']({}, opts)}
					</Button>
				</Group>
			</Stack>
			<div className="plx-plugin-tool__scroll" style={{ padding: 'var(--mantine-spacing-xs)' }}>
				<LogPreview owner={owner} onlyProblems={onlyProblems} />
			</div>
		</section>
	)
}
