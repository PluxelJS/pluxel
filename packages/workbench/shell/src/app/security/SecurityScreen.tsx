import { m } from '#i18n'
import { Badge, Button, DataList, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { ErrorState } from '../../components'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { RefreshAction } from '../workbench/RefreshAction'

export function SecurityScreen() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const security = useRuntimeManagementClient().security
	const overview = useQuery({
		queryKey: managementQueryKeys.securityOverview(),
		queryFn: () => security.readOverview(),
	})
	if (overview.isPending)
		return (
			<Group role="status" justify="center" p="xl">
				<Loader size="sm" />
				<Text c="dimmed">{m['security.loadingAccess']({}, opts)}</Text>
			</Group>
		)
	if (overview.error || !overview.data)
		return (
			<ErrorState
				title={m['security.loadAccessFailed']({}, opts)}
				message={runtimeErrorMessage(overview.error, m['security.loadAccessFallback']({}, opts))}
				onRetry={() => void overview.refetch()}
			/>
		)
	const access = overview.data.adminAccess
	const unconfigured = m['security.unconfigured']({}, opts)
	const fields = [
		{ label: m['security.fieldPolicy']({}, opts), value: access.policy },
		{ label: m['security.fieldProvider']({}, opts), value: access.provider?.label ?? unconfigured },
		{ label: m['security.fieldMethod']({}, opts), value: access.provider?.method ?? unconfigured },
		{
			label: m['security.fieldRemoteStatus']({}, opts),
			value: (
				<Badge color={access.provider?.ready ? 'green' : 'orange'}>
					{access.provider
						? access.provider.ready
							? m['security.statusReady']({}, opts)
							: m['security.statusPending']({}, opts)
						: m['security.statusLocalOnly']({}, opts)}
				</Badge>
			),
		},
	]
	return (
		<Stack gap="md" miw={0}>
			<Paper withBorder p="md" radius="md" miw={0}>
				<Stack gap="md">
					<Group gap="xs">
						<Title order={2} size="h4">
							{m['security.adminAccessTitle']({}, opts)}
						</Title>
						<RefreshAction
							label={m['security.refreshAccess']({}, opts)}
							loading={overview.isFetching}
							onClick={() => void overview.refetch()}
						/>
					</Group>
					<DataList
						orientation="vertical"
						style={{
							display: 'grid',
							gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
							overflowWrap: 'anywhere',
						}}
					>
						{fields.map(({ label, value }) => (
							<DataList.Item key={label}>
								<DataList.ItemLabel>{label}</DataList.ItemLabel>
								<DataList.ItemValue>{value}</DataList.ItemValue>
							</DataList.Item>
						))}
					</DataList>
				</Stack>
			</Paper>
			<Paper withBorder p="md" radius="md" miw={0}>
				<Group justify="space-between" gap="sm">
					<Title order={2} size="h4">
						Vault
					</Title>
					<Button component={RouterLinkAdapter} to="/apps" variant="default">
						{m['security.openAppDirectory']({}, opts)}
					</Button>
				</Group>
			</Paper>
		</Stack>
	)
}
