import { m } from '#i18n/messages'
import { Alert, Anchor, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { useQuery } from '@tanstack/react-query'
import { ErrorState } from '../../components'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { RefreshAction } from '../workbench/RefreshAction'
import { OutboundHttpEditor } from './OutboundHttpEditor'
import { buildOutboundHttpActivityHref } from './paths'

export function OutboundHttpSettings({ owner }: { owner: PluginNodeAddress | null }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const query = useQuery({
		queryKey: managementQueryKeys.outboundHttpScope(owner),
		queryFn: () => management.outboundHttp.get(owner),
	})
	const snapshot = query.data

	return (
		<Paper withBorder p="md" miw={0}>
			<Stack gap="md">
				<Group gap="sm">
					<Title order={2} size="h4">
						{owner
							? m['outbound.nodePolicyTitle']({}, opts)
							: m['outbound.hostPolicyTitle']({}, opts)}
					</Title>
					<RefreshAction
						label={m['outbound.refreshSettings']({}, opts)}
						loading={query.isFetching}
						onClick={() => void query.refetch()}
					/>
					{owner && snapshot?.managed && snapshot.records !== 'off' && (
						<Anchor
							component={RouterLinkAdapter}
							to={buildOutboundHttpActivityHref(owner)}
							size="sm"
						>
							{snapshot.records === 'summary'
								? m['outbound.nodeSummaryLink']({}, opts)
								: m['outbound.nodeRecordsLink']({}, opts)}
						</Anchor>
					)}
				</Group>
				{snapshot ? (
					<>
						{query.isRefetchError && (
							<Alert color="red" title={m['outbound.refreshSettingsFailed']({}, opts)}>
								{runtimeErrorMessage(query.error)}
							</Alert>
						)}
						{snapshot.managed ? (
							<OutboundHttpEditor snapshot={snapshot} />
						) : (
							<Text size="sm" c="dimmed">
								{m['outbound.unmanagedSettings']({}, opts)}
							</Text>
						)}
					</>
				) : query.isPending ? (
					<Group role="status">
						<Loader size="sm" />
						<Text size="sm" c="dimmed">
							{m['outbound.loadingSettings']({}, opts)}
						</Text>
					</Group>
				) : (
					<ErrorState
						title={m['outbound.unavailableSettings']({}, opts)}
						message={runtimeErrorMessage(query.error)}
						onRetry={() => void query.refetch()}
					/>
				)}
			</Stack>
		</Paper>
	)
}
