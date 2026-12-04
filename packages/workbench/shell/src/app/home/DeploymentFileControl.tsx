import { Alert, Button, Group, Modal, Stack, Table, Text } from '@mantine/core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { formatPluginNodeReference } from '@pluxel/core'
import { useState } from 'react'
import { useRuntimeManagementClient } from '../../runtime'
import { managementQueryKeys, refetchManagementQuery } from '../managementQuery'
import { refreshPluginReadModels } from '../plugins/pluginReadModels'

export function DeploymentFileControl() {
	const [opened, setOpened] = useState(false)
	return (
		<>
			<Button variant="default" onClick={() => setOpened(true)}>
				部署文件
			</Button>
			<Modal size="lg" opened={opened} onClose={() => setOpened(false)} title="部署文件">
				{opened && <DeploymentFileReview />}
			</Modal>
		</>
	)
}

const changeLabel = { added: '新增', changed: '修改', removed: '移除' }

function policyValue(input?: boolean | string | number | null): string {
	if (input === undefined) return '未声明'
	if (input === null) return '清除'
	return String(input)
}

function DeploymentFileReview() {
	const { deployment } = useRuntimeManagementClient()
	const cache = useQueryClient()
	const state = useQuery({
		queryKey: managementQueryKeys.configState(),
		queryFn: () => deployment.status(),
	})
	const preview = useQuery({
		queryKey: [...managementQueryKeys.configState(), 'pending'],
		queryFn: deployment.previewPendingPolicy,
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
				<Alert color={issues.length > 0 ? 'yellow' : 'green'} title="已采用部署文件">
					<Text size="sm">配置变化涉及 {result.value.changedNodes.length} 个节点。</Text>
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
					<Text fw={600}>待采用的修订 {pending.revision}</Text>
					<Table.ScrollContainer minWidth={460}>
						<Table aria-label="策略变更">
							<Table.Thead>
								<Table.Tr>
									<Table.Th>策略项</Table.Th>
									<Table.Th>当前声明</Table.Th>
									<Table.Th>待采用</Table.Th>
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
										{paths.length > 0 && ' · ' + paths.map((path) => path.join(' / ')).join('、')}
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
							? '当前使用会话配置。'
							: '没有待采用的部署策略。'}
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
					刷新预览
				</Button>
				{pending && (
					<Button
						size="xs"
						loading={adoption.isPending}
						disabled={preview.isFetching}
						onClick={() => adoption.mutate(pending.revision)}
					>
						采用此修订
					</Button>
				)}
			</Group>
		</Stack>
	)
}
