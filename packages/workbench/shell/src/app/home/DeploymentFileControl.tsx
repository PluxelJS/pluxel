import { m } from '#i18n/messages'
import { Alert, Button, Group, Modal, Stack, Table, Text } from '@mantine/core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { formatPluginNodeReference } from '@pluxel/core'
import { useState } from 'react'
import { useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys, refetchManagementQuery } from '../managementQuery'
import { refreshPluginReadModels } from '../plugins/pluginReadModels'

export interface DeploymentFileControlProps {
	trigger?: 'button' | 'none'
	opened?: boolean
	onOpenChange?: (opened: boolean) => void
}

export function DeploymentFileControl({
	trigger = 'button',
	opened: controlledOpened,
	onOpenChange,
}: DeploymentFileControlProps = {}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [uncontrolledOpened, setUncontrolledOpened] = useState(false)
	const opened = controlledOpened ?? uncontrolledOpened
	const setOpened = (next: boolean) => {
		if (controlledOpened === undefined) setUncontrolledOpened(next)
		onOpenChange?.(next)
	}
	return (
		<>
			{trigger === 'button' ? (
				<Button size="sm" variant="default" onClick={() => setOpened(true)}>
					{m['home.deploymentButton']({}, opts)}
				</Button>
			) : null}
			<Modal
				size="lg"
				opened={opened}
				onClose={() => setOpened(false)}
				title={m['home.deploymentModalTitle']({}, opts)}
			>
				{opened && <DeploymentFileReview />}
			</Modal>
		</>
	)
}

function DeploymentFileReview() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const { deployment } = useRuntimeManagementClient()
	const cache = useQueryClient()
	const state = useQuery({
		queryKey: managementQueryKeys.configState(),
		queryFn: () => deployment.status(),
	})
	const preview = useQuery({
		queryKey: [...managementQueryKeys.configState(), 'pending'],
		queryFn: deployment.previewPendingDeployment,
		staleTime: 0,
	})
	const adoption = useMutation({
		mutationFn: deployment.reload,
		onSettled: async () => {
			await Promise.allSettled([
				state.refetch(),
				preview.refetch(),
				refetchManagementQuery(cache, managementQueryKeys.hostPolicy()),
				cache.invalidateQueries({ queryKey: managementQueryKeys.pluginSavedConfigs() }),
				refreshPluginReadModels(cache),
			])
		},
	})
	const changeLabel = {
		added: m['home.deploymentAdded']({}, opts),
		changed: m['home.deploymentChanged']({}, opts),
		removed: m['home.deploymentRemoved']({}, opts),
	}
	const policyValue = (input?: boolean | string | number | null): string => {
		if (input === undefined) return m['home.deploymentUndeclared']({}, opts)
		if (input === null) return m['home.deploymentClear']({}, opts)
		return String(input)
	}
	const result = adoption.data
	const report =
		result?.ok && result.value.report.core.status === 'committed'
			? result.value.report.core.summary.lifecycleReport
			: undefined
	const issues = result?.ok
		? [
				...result.value.applications.flatMap(({ owner, applyFailure }) =>
					applyFailure ? [formatPluginNodeReference(owner) + ' · ' + applyFailure.message] : [],
				),
				...(report?.issues.map(
					({ plugin, message }) => formatPluginNodeReference(plugin) + ' · ' + message,
				) ?? []),
			]
		: []
	const error =
		(result?.ok === false ? result.message : undefined) ??
		adoption.error?.message ??
		state.data?.document.error ??
		preview.error?.message ??
		state.error?.message
	const pending = preview.data
	return (
		<Stack gap="sm">
			{error && (
				<Alert color="red" role="alert">
					{error}
				</Alert>
			)}
			{result?.ok && (
				<Alert
					color={issues.length > 0 ? 'yellow' : 'green'}
					title={m['home.deploymentAdopted']({}, opts)}
				>
					<Text size="sm">
						{m['home.deploymentChangedNodes']({ count: result.value.changedNodes.length }, opts)}
					</Text>
					{issues.length > 0 && (
						<ul>
							{issues.map((issue, index) => (
								<li key={index}>{issue}</li>
							))}
						</ul>
					)}
				</Alert>
			)}
			{pending ? (
				<>
					<Text fw={600}>
						{m['home.deploymentPendingRevision']({ revision: pending.revision }, opts)}
					</Text>
					<Table.ScrollContainer minWidth={460}>
						<Table aria-label={m['home.deploymentChangesAria']({}, opts)}>
							<Table.Thead>
								<Table.Tr>
									<Table.Th>{m['home.deploymentColItem']({}, opts)}</Table.Th>
									<Table.Th>{m['home.deploymentColCurrent']({}, opts)}</Table.Th>
									<Table.Th>{m['home.deploymentColPending']({}, opts)}</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{pending.policyChanges.map(({ path, before, after }) => (
									<Table.Tr key={JSON.stringify(path)}>
										<Table.Td>{path.join(' / ')}</Table.Td>
										<Table.Td>{policyValue(before)}</Table.Td>
										<Table.Td>{policyValue(after)}</Table.Td>
									</Table.Tr>
								))}
							</Table.Tbody>
						</Table>
					</Table.ScrollContainer>
					{pending.configs.length > 0 && (
						<ul>
							{pending.configs.map(({ owner, change, paths }) => {
								const reference = formatPluginNodeReference(owner)
								return (
									<li key={reference}>
										{reference} · {changeLabel[change]}
										{paths.length > 0 &&
											' · ' +
												paths.map((path) => path.join(' / ')).join(locale === 'en' ? ', ' : '、')}
									</li>
								)
							})}
						</ul>
					)}
				</>
			) : (
				!error &&
				!preview.isPending &&
				!result?.ok && (
					<Text size="sm">
						{state.data?.document.state === 'session'
							? m['home.deploymentSessionMode']({}, opts)
							: m['home.deploymentNoPending']({}, opts)}
					</Text>
				)
			)}
			<Group>
				<Button
					size="xs"
					variant="default"
					loading={state.isFetching || preview.isFetching}
					disabled={adoption.isPending}
					onClick={() => {
						adoption.reset()
						void state.refetch()
						void preview.refetch()
					}}
				>
					{m['home.deploymentRefreshPreview']({}, opts)}
				</Button>
				{pending && (
					<Button
						size="xs"
						loading={adoption.isPending}
						disabled={preview.isFetching}
						onClick={() => adoption.mutate(pending.revision)}
					>
						{m['home.deploymentAdoptRevision']({}, opts)}
					</Button>
				)}
			</Group>
		</Stack>
	)
}
