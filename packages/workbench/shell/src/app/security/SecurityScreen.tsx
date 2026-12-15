import { m } from '#i18n/messages'
import { Badge, Button, DataList, Group, Loader, Paper, Stack, Text, Title } from '@mantine/core'
import { IconLock, IconLockOpen } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { ErrorState } from '../../components'
import { resolveVaultEntryHref } from '../../workbench/entry-link'
import { useOptionalWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { RouterLinkAdapter } from '../router/RouterLinkAdapter'
import { RefreshAction } from '../workbench/RefreshAction'

export function SecurityScreen() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const security = useRuntimeManagementClient().security
	const workbenchSnapshot = useOptionalWorkbenchTargetSnapshot(null)
	const vaultEntry = resolveVaultEntryHref(workbenchSnapshot)
	const overview = useQuery({
		queryKey: managementQueryKeys.securityOverview(),
		queryFn: () => security.readOverview(),
	})
	const vaultState = overview.data?.vault?.enabled ? overview.data.vault.state : null
	const scopesQuery = useQuery({
		queryKey: ['management', 'security', 'vault', 'scopes'],
		queryFn: () => security.vault.scopes(),
		enabled: Boolean(vaultState),
		staleTime: 30_000,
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
	const access = overview.data.managementAccess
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
	const scopeCount = scopesQuery.data?.length
	return (
		<Stack gap="md" miw={0}>
			<Paper withBorder p="md" radius="md" miw={0}>
				<Stack gap="md">
					<Group gap="xs">
						<Title order={2} size="h4">
							{m['security.managementAccessTitle']({}, opts)}
						</Title>
						<RefreshAction
							label={m['security.refreshAccess']({}, opts)}
							loading={overview.isFetching || scopesQuery.isFetching}
							onClick={() => {
								void overview.refetch()
								if (vaultState) void scopesQuery.refetch()
							}}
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
				<Stack gap="sm">
					<Group justify="space-between" gap="sm" wrap="wrap">
						<Group gap="xs" wrap="wrap">
							<Title order={2} size="h4">
								{m['plugin.vault']({}, opts)}
							</Title>
							{vaultState ? (
								<Badge
									variant="light"
									color={vaultState.unlocked ? 'teal' : 'yellow'}
									leftSection={
										vaultState.unlocked ? <IconLockOpen size={12} /> : <IconLock size={12} />
									}
								>
									{vaultState.unlocked
										? m['security.vaultUnlocked']({}, opts)
										: m['security.vaultLocked']({}, opts)}
								</Badge>
							) : (
								<Badge variant="light" color="gray">
									{unconfigured}
								</Badge>
							)}
						</Group>
						<Button
							component={RouterLinkAdapter}
							to={vaultEntry.href}
							variant={vaultState && !vaultState.unlocked ? 'filled' : 'default'}
							size="xs"
						>
							{vaultEntry.direct
								? m['security.openVault']({}, opts)
								: m['security.openAppDirectory']({}, opts)}
						</Button>
					</Group>
					{vaultState && (
						<DataList
							orientation="vertical"
							style={{
								display: 'grid',
								gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
								overflowWrap: 'anywhere',
							}}
						>
							<DataList.Item>
								<DataList.ItemLabel>{m['security.vaultBackend']({}, opts)}</DataList.ItemLabel>
								<DataList.ItemValue>{vaultState.backend}</DataList.ItemValue>
							</DataList.Item>
							<DataList.Item>
								<DataList.ItemLabel>{m['security.vaultScopes']({}, opts)}</DataList.ItemLabel>
								<DataList.ItemValue>
									{typeof scopeCount === 'number' ? scopeCount : '—'}
								</DataList.ItemValue>
							</DataList.Item>
							<DataList.Item>
								<DataList.ItemLabel>{m['security.vaultStatus']({}, opts)}</DataList.ItemLabel>
								<DataList.ItemValue>
									{vaultState.writable
										? m['security.writable']({}, { locale })
										: m['security.readOnly']({}, { locale })}
								</DataList.ItemValue>
							</DataList.Item>
						</DataList>
					)}
				</Stack>
			</Paper>
		</Stack>
	)
}
