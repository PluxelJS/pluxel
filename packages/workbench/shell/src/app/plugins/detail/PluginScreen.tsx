import { m } from '#i18n/messages'
import { Skeleton, Stack } from '@mantine/core'
import { IconPuzzle } from '@tabler/icons-react'
import { memo, useMemo, useLayoutEffect } from 'react'
import { EmptyState, ErrorState } from '../../../components'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { usePluginConfig } from '../config/usePluginConfig'
import { PluginScopeProvider } from './context'
import { RightPane } from './RightPane'
import { useCurrentPathname } from '../../router/useCurrentRoute'
import { parsePluginDetailHref } from '../../../workbench/paths'
import { useOptionalWorkbenchTargetSnapshot } from '../../../workbench/runtime'
import { usePluginDetailSearch } from './pluginDetailSearchState'
import {
	useDocumentPlugin,
	useDocumentWorkspace,
	useOptionalWorkbenchDocument,
} from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import { usePluginDetail } from './usePluginDetail'
import { PLUGIN_OUTBOUND_HTTP_PATH } from '../../outbound-http/paths'

function PluginSkeleton() {
	return (
		<Stack p="md">
			<Skeleton h={24} w="40%" />
			<Skeleton h={120} />
			<Skeleton h={240} />
		</Stack>
	)
}

export interface PluginScreenProps {
	pluginRoute: string
}

export const PluginScreen = memo(function PluginScreen({ pluginRoute }: PluginScreenProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const pathname = useCurrentPathname()
	const search = usePluginDetailSearch()
	const parsedDetail = useMemo(() => parsePluginDetailHref(pathname), [pathname])
	const restPath = parsedDetail?.path ?? ''
	const isConfig = !restPath || restPath === '/config' || restPath === PLUGIN_OUTBOUND_HTTP_PATH
	useDocumentWorkspace(!isConfig ? 'apps' : 'plugins')
	const { status, hasStatusSnapshot, dependencyGraph, error, loading, refetch } =
		usePluginDetail(pluginRoute)
	const document = useOptionalWorkbenchDocument()
	const session = useOptionalWorkspaceSession()
	const targetAddress = status?.address ?? parsedDetail?.target
	const workbenchSnapshot = useOptionalWorkbenchTargetSnapshot(
		isConfig && targetAddress ? targetAddress : null,
	)
	const defaultTabEntry =
		isConfig && restPath === '' && !search.entry && targetAddress && workbenchSnapshot
			? workbenchSnapshot.tabs.find(
					(candidate) => candidate.placement.kind === 'tab' && candidate.placement.default === true,
				)
			: undefined
	const waitingForDefaultTab = Boolean(
		isConfig &&
		restPath === '' &&
		!search.entry &&
		status?.lifecycleState === 'running' &&
		workbenchSnapshot?.state === 'loading',
	)
	const activeEntryKey = isConfig ? (search.entry ?? defaultTabEntry?.descriptor.key) : undefined
	useDocumentPlugin(targetAddress, activeEntryKey)
	const configState = usePluginConfig(
		!activeEntryKey && !waitingForDefaultTab && isConfig && restPath !== PLUGIN_OUTBOUND_HTTP_PATH
			? status?.address
			: undefined,
	)

	if (!pluginRoute) {
		return (
			<EmptyState
				icon={<IconPuzzle size={28} stroke={1.5} />}
				title={m['plugin.selectPromptTitle']({}, opts)}
				description={m['plugin.selectPromptDesc']({}, opts)}
				minHeight="100%"
			/>
		)
	}

	if (hasStatusSnapshot && !status && !loading) {
		return (
			<EmptyState
				icon={<IconPuzzle size={28} stroke={1.5} />}
				title={m['plugin.notFoundTitle']({}, opts)}
				description={m['plugin.notFoundDesc']({ route: pluginRoute }, opts)}
				minHeight="100%"
			/>
		)
	}

	if (error && !status) {
		return (
			<ErrorState
				title={m['plugin.loadErrorTitle']({}, opts)}
				message={error.message || m['plugin.loadErrorFallback']({}, opts)}
				onRetry={() => void refetch()}
				minHeight="100%"
			/>
		)
	}

	if (!status) return <PluginSkeleton />

	return (
		<PluginScopeProvider value={{ status, dependencyGraph, refetch }}>
			{document && session && isConfig ? (
				<PluginDocumentTitle
					session={session}
					pluginRoute={pluginRoute}
					pluginLabel={status.label.text}
				/>
			) : null}
			<div className="plx-pluginDocument">
				<RightPane config={configState} />
			</div>
		</PluginScopeProvider>
	)
})

function PluginDocumentTitle({
	session,
	pluginRoute,
	pluginLabel,
}: {
	session: NonNullable<ReturnType<typeof useOptionalWorkspaceSession>>
	pluginRoute: string
	pluginLabel: string
}) {
	const document = useOptionalWorkbenchDocument()!
	useLayoutEffect(() => {
		const state = document.state
		const previous = state.title
		state.title = pluginLabel
		session.notifyContentState()
		return () => {
			if (state.title === pluginLabel) state.title = previous
			session.notifyContentState()
		}
	}, [session, document.state, pluginRoute, pluginLabel])
	return null
}
