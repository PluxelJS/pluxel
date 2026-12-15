import { formatPluginNodeRoute } from '@pluxel/core'
import { useWorkbenchState } from '@worksplit/react'
import { useSyncExternalStore } from 'react'
import { PluginCatalog } from '../plugins/catalog/PluginCatalog'
import { LeftPanelHeader } from './LeftPanelHeader'
import { useWorkspaceSession } from './workspaceContext'

export function PluginNavigation() {
	const session = useWorkspaceSession()
	const activeId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	const visible = useWorkbenchState(session.workbench, () => session.isToolVisible('navigation'))
	useSyncExternalStore(session.subscribeContentState, session.getContentRevision)
	if (!visible) return null
	const owner = activeId ? session.documents.get(activeId)?.plugin : undefined
	return (
		<div className="plx-pluginCatalogPage" style={{ flexDirection: 'column', height: '100%' }}>
			<LeftPanelHeader />
			<PluginCatalog activeId={owner ? formatPluginNodeRoute(owner) : undefined} />
		</div>
	)
}
