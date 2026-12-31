import { m } from '#i18n/messages'
import { ActionIcon, Tooltip } from '@mantine/core'
import { formatPluginNodeReference } from '@pluxel/core'
import type { WorkbenchIcon } from '@pluxel/workbench'
import { IconLayoutSidebarLeftCollapse, IconX } from '@tabler/icons-react'
import { useWorkbenchState } from '@worksplit/react'
import { BorderNode, TabNode } from 'flexlayout-react'
import { useSyncExternalStore } from 'react'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import type { PanelIdentity } from './panelTabs'
import { useWorkspaceSession } from './workspaceContext'
import { WorkbenchEntryIcon } from './WorkbenchEntryIcon'

interface LeftPanelTab {
	id: string
	label: string
	icon?: WorkbenchIcon
	closable: boolean
}

export function LeftPanelHeader() {
	const session = useWorkspaceSession()
	const locale = useOptionalAppLocale()
	const opts = { locale }
	useWorkbenchState(session.workbench, (state) => state.revision)
	const activeId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	const owner = activeId ? session.documents.get(activeId)?.plugin : undefined
	const ownerSnapshot = useWorkbenchTargetSnapshot(owner ?? null)

	const border = session.workbench.model.getNodeById('border_left')
	if (!(border instanceof BorderNode)) return null

	const pluginPanels = border
		.getChildren()
		.filter((child): child is TabNode => child instanceof TabNode && child.getId() !== 'navigation')
	if (pluginPanels.length === 0) return null

	const tabs: LeftPanelTab[] = []
	if (session.activeWorkspace() === 'plugins') {
		tabs.push({
			id: 'navigation',
			label: m['nav.pages.plugins']({}, opts),
			closable: false,
		})
	}
	const layoutEntries = ownerSnapshot?.layout?.entries ?? []
	for (const node of pluginPanels) {
		const panel = (node.getConfig() as { pluginPanel?: PanelIdentity } | undefined)?.pluginPanel
		const matched = panel
			? layoutEntries.find(
					(entry) =>
						entry.placement.kind === 'panel' &&
						entry.descriptor.key === panel.key &&
						formatPluginNodeReference(entry.target.node) === panel.owner,
				)
			: undefined
		tabs.push({
			id: node.getId(),
			label: node.getName(),
			...(matched?.placement.icon ? { icon: matched.placement.icon } : {}),
			closable: true,
		})
	}

	const selectedId = border.getSelectedNode()?.getId()
	const collapseLabel = m['layout.collapseLeftPanel']({}, opts)

	return (
		<div className="plx-leftPanelHeader">
			<div className="plx-leftPanelHeader__tabs" role="tablist">
				{tabs.map((tab) => {
					const active = tab.id === selectedId
					return (
						<div
							key={tab.id}
							className="plx-leftPanelHeader__tab"
							data-active={active ? 'true' : undefined}
						>
							<button
								type="button"
								role="tab"
								aria-selected={active}
								className="plx-leftPanelHeader__tabButton"
								onClick={() => {
									void session.workbench
										.activate(tab.id)
										.then((result) => session.check(result))
										.catch((error: unknown) => session.report(error))
								}}
							>
								{tab.icon ? (
									<WorkbenchEntryIcon
										icon={tab.icon}
										icons={ownerSnapshot?.layout?.icons}
										size={13}
									/>
								) : null}
								<span>{tab.label}</span>
							</button>
							{tab.closable && (
								<button
									type="button"
									className="plx-leftPanelHeader__close"
									aria-label={m['layout.closePanelTab']({ label: tab.label }, opts)}
									onClick={() => {
										void session.workbench
											.close(tab.id)
											.then(async (result) => {
												session.check(result)
												if (result.status === 'applied') await session.syncWorkspacePanels()
												return undefined
											})
											.catch((error: unknown) => session.report(error))
									}}
								>
									<IconX size={12} stroke={1.8} aria-hidden />
								</button>
							)}
						</div>
					)
				})}
			</div>
			<Tooltip label={collapseLabel} openDelay={300}>
				<ActionIcon
					size="xs"
					variant="subtle"
					color="gray"
					className="plx-leftPanelHeader__collapse"
					aria-label={collapseLabel}
					onClick={() => {
						void session.toggleBorder('left').catch((error: unknown) => session.report(error))
					}}
				>
					<IconLayoutSidebarLeftCollapse size={15} stroke={1.7} aria-hidden />
				</ActionIcon>
			</Tooltip>
		</div>
	)
}
