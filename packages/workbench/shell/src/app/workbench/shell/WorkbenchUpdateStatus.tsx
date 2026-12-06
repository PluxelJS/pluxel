import { m } from '#i18n'
import {
	ActionIcon,
	Badge,
	Button,
	CopyButton,
	Divider,
	Group,
	Popover,
	Stack,
	Text,
	Tooltip,
} from '@mantine/core'
import type { RuntimeUpdateSnapshot } from '@pluxel/services/management/client'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
	IconAdjustmentsHorizontal,
	IconAlertTriangle,
	IconCheck,
	IconClipboardText,
	IconCloud,
	IconCopy,
	IconCpu,
	IconFileDiff,
	IconLoader2,
	IconRefresh,
	IconTerminal2,
} from '@tabler/icons-react'
import { useState } from 'react'
import { useOptionalRuntimeManagementClient } from '../../../runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { managementQueryKeys, refetchManagementQuery } from '../../managementQuery'
import { useOptionalRuntimeMeta } from '../../product'
import { useRuntimeUpdates } from '../../runtimeUpdates'
import { useOptionalWorkspaceNavigation } from '../context'

export const UPDATE_PHASE_LABELS_ZH = {
	evaluate: '加载候选版本',
	artifacts: '准备界面产物',
	inject: '校验插件目录',
	commit: '提交运行版本',
	lifecycle: '启动插件与依赖',
	'application-reload': '重新载入应用',
} satisfies Record<NonNullable<RuntimeUpdateSnapshot['phase']>, string>

export const UPDATE_PHASE_LABELS_EN = {
	evaluate: 'Loading candidate revision',
	artifacts: 'Preparing UI artifacts',
	inject: 'Validating plugin catalog',
	commit: 'Committing runtime revision',
	lifecycle: 'Starting plugins & dependencies',
	'application-reload': 'Reloading application',
} satisfies Record<NonNullable<RuntimeUpdateSnapshot['phase']>, string>

export function formatRuntimeUpdateError(
	snapshot: RuntimeUpdateSnapshot | null,
	error: string | null,
): string {
	if (error) return error
	const err = snapshot?.error
	if (!err) return ''
	const parts: string[] = []
	if (err.file) parts.push(`File: ${err.file}`)
	parts.push(err.message)
	if (err.importChain.length > 0) parts.push(`Import chain: ${err.importChain.join(' -> ')}`)
	return parts.join('\n')
}

export interface WorkbenchUpdateStatusProps {
	onOpenPolicy?: () => void
	onOpenDeployment?: () => void
}

function usePendingDeploymentCount(enabled: boolean): number {
	const client = useOptionalRuntimeManagementClient()
	const active = Boolean(enabled && client)
	const query = useQuery({
		queryKey: [...managementQueryKeys.configState(), 'pending'],
		queryFn: () => client!.deployment.previewPendingPolicy(),
		enabled: active,
		staleTime: 15_000,
		refetchOnWindowFocus: true,
	})
	if (!active || !query.data) return 0
	const count = query.data.policyChanges.length + query.data.configs.length
	return count > 0 ? count : 1
}

function RefreshRuntimeButton({ isEn, onRefreshed }: { isEn: boolean; onRefreshed?: () => void }) {
	const queryClient = useQueryClient()
	const [refreshing, setRefreshing] = useState(false)
	const handleRefresh = async () => {
		setRefreshing(true)
		try {
			await Promise.allSettled([
				refetchManagementQuery(queryClient, managementQueryKeys.pluginOverview()),
				refetchManagementQuery(queryClient, managementQueryKeys.pluginDependencyGraph()),
				queryClient.invalidateQueries({ queryKey: managementQueryKeys.configState() }),
			])
			onRefreshed?.()
		} finally {
			setRefreshing(false)
		}
	}
	return (
		<Tooltip label={isEn ? 'Refresh runtime snapshot' : '刷新运行态快照'}>
			<ActionIcon
				size="sm"
				variant="subtle"
				color="gray"
				loading={refreshing}
				aria-label={isEn ? 'Refresh runtime snapshot' : '刷新运行态快照'}
				onClick={() => void handleRefresh()}
			>
				<IconRefresh size={14} />
			</ActionIcon>
		</Tooltip>
	)
}

function OptionalRefreshButton({ isEn }: { isEn: boolean }) {
	const client = useOptionalRuntimeManagementClient()
	if (!client) return null
	return <RefreshRuntimeButton isEn={isEn} />
}

function DiagnosticsCopyButton({
	isEn,
	runtimeLabel,
	mode,
	platform,
	provider,
	snapshot,
	error,
}: {
	isEn: boolean
	runtimeLabel: string | null
	mode?: string
	platform?: string | null
	provider?: string | null
	snapshot: RuntimeUpdateSnapshot | null
	error: string | null
}) {
	const lines = [
		`Runtime: ${runtimeLabel ?? 'unknown'}${mode ? ` (${mode})` : ''}`,
		...(platform ? [`Platform: ${platform}`] : []),
		...(provider ? [`Provider: ${provider}`] : []),
		`HMR: ${
			error
				? `error (${error})`
				: snapshot
					? `#${snapshot.sequence} ${snapshot.state}${snapshot.outcome ? ` / ${snapshot.outcome}` : ''} (${Math.round(snapshot.durationMs)}ms)`
					: 'idle'
		}`,
		...(snapshot?.trigger ? [`Trigger: ${snapshot.trigger}`] : []),
		...(snapshot?.error?.file ? [`Error file: ${snapshot.error.file}`] : []),
		...(snapshot?.error?.message ? [`Error: ${snapshot.error.message}`] : []),
		`URL: ${typeof location !== 'undefined' ? location.href : ''}`,
	]
	return (
		<CopyButton value={lines.join('\n')}>
			{({ copied, copy }) => (
				<Tooltip
					label={
						copied
							? isEn
								? 'Diagnostics copied'
								: '已复制诊断摘要'
							: isEn
								? 'Copy runtime diagnostics'
								: '复制运行态诊断摘要'
					}
				>
					<ActionIcon
						size="sm"
						variant="subtle"
						color={copied ? 'teal' : 'gray'}
						aria-label={isEn ? 'Copy runtime diagnostics' : '复制运行态诊断摘要'}
						onClick={copy}
					>
						{copied ? <IconCheck size={14} /> : <IconClipboardText size={14} />}
					</ActionIcon>
				</Tooltip>
			)}
		</CopyButton>
	)
}

export function WorkbenchUpdateStatus({
	onOpenPolicy,
	onOpenDeployment,
}: WorkbenchUpdateStatusProps = {}) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const opts = { locale }
	const { snapshot, ready, error } = useRuntimeUpdates()
	const meta = useOptionalRuntimeMeta()
	const managementClient = useOptionalRuntimeManagementClient()
	const navigation = useOptionalWorkspaceNavigation()
	const [opened, setOpened] = useState(false)

	const capabilities = meta?.protocol?.capabilities ?? []
	const hasDeployment = Boolean(
		managementClient && capabilities.includes('host.deployment') && onOpenDeployment,
	)
	const hasPolicy = Boolean(
		managementClient && capabilities.includes('host.policy') && onOpenPolicy,
	)
	const pendingDeploymentCount = usePendingDeploymentCount(hasDeployment)

	const isProd = meta?.platform?.mode === 'production'
	const showHmrSection = !isProd || Boolean(snapshot) || Boolean(error)
	const updating = snapshot?.state === 'updating'
	const preparing =
		snapshot?.phase === 'evaluate' ||
		snapshot?.phase === 'artifacts' ||
		snapshot?.phase === 'inject'
	const restored = snapshot?.outcome === 'restored-previous'
	const failed = snapshot?.outcome === 'failed'
	const retained = snapshot?.outcome === 'retained-previous'
	const hmrIssues =
		failed || restored || retained || snapshot?.outcome === 'applied-with-issues' || Boolean(error)

	const platform = meta?.platform
	const runtimeLabel = platform
		? [platform.runtime.name ?? 'runtime', platform.runtime.version].filter(Boolean).join(' ')
		: null

	// If in production with no runtime meta and no host controls, hide completely.
	if (!showHmrSection && !runtimeLabel && !hasDeployment && !hasPolicy) return null

	const phases = isEn ? UPDATE_PHASE_LABELS_EN : UPDATE_PHASE_LABELS_ZH
	const hasWarning = hmrIssues || pendingDeploymentCount > 0
	const color = hmrIssues || pendingDeploymentCount > 0 ? 'yellow' : updating ? 'blue' : 'teal'
	const tone = hasWarning ? 'warning' : updating ? 'info' : 'ok'

	const triggerLabel = hmrIssues
		? isEn
			? error
				? 'HMR offline'
				: failed
					? 'HMR failed'
					: 'HMR issues'
			: error
				? 'HMR 离线'
				: failed
					? 'HMR 失败'
					: 'HMR 异常'
		: updating
			? isEn
				? snapshot?.phase
					? phases[snapshot.phase]
					: 'Updating…'
				: snapshot?.phase
					? phases[snapshot.phase]
					: '热更新中…'
			: pendingDeploymentCount > 0
				? isEn
					? `Pending deploy (${pendingDeploymentCount})`
					: `部署待应用 (${pendingDeploymentCount})`
				: isProd
					? isEn
						? 'Host'
						: '宿主'
					: snapshot
						? `HMR #${snapshot.sequence}`
						: ready
							? 'HMR'
							: isEn
								? 'Host'
								: '宿主'

	const copyErrorText = formatRuntimeUpdateError(snapshot, error)
	const ariaLabel = isEn
		? `Host & runtime status: ${triggerLabel}`
		: `宿主与运行态：${triggerLabel}`

	return (
		<Popover
			opened={opened}
			onChange={setOpened}
			width={400}
			position="bottom-end"
			withArrow
			shadow="md"
		>
			<Popover.Target>
				<button
					type="button"
					className="plx-hostStatus__trigger plx-workspace__update-status"
					data-tone={tone}
					aria-label={ariaLabel}
					title={ariaLabel}
					onClick={() => setOpened((value) => !value)}
				>
					{updating ? (
						<IconLoader2 size={13} className="plx-hostStatus__spin" aria-hidden />
					) : hasWarning ? (
						<IconAlertTriangle size={13} aria-hidden />
					) : (
						<span className="plx-hostStatus__dot" data-tone={tone} aria-hidden />
					)}
					<span className="plx-hostStatus__label" role="status" aria-live="polite">
						{triggerLabel}
					</span>
				</button>
			</Popover.Target>
			<Popover.Dropdown style={{ maxWidth: 'calc(100vw - 24px)' }}>
				<Stack gap="sm">
					{/* Section 1: Runtime Environment & Quick Tools */}
					<Group justify="space-between" gap="xs" wrap="nowrap">
						<Stack gap={2} style={{ minWidth: 0 }}>
							<Text fw={650} size="sm">
								{isEn ? 'Host & Runtime' : '宿主与运行态'}
							</Text>
							{runtimeLabel ? (
								<Group gap={6} wrap="wrap">
									<Text
										size="xs"
										c="dimmed"
										style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
									>
										<IconCpu size={12} aria-hidden />
										{runtimeLabel}
									</Text>
									{platform?.mode ? (
										<Badge
											size="xs"
											variant="light"
											color={platform.mode === 'production' ? 'teal' : 'gray'}
										>
											{platform.mode}
										</Badge>
									) : null}
									{platform?.deployment.provider ? (
										<Badge
											size="xs"
											variant="light"
											color="cyan"
											leftSection={<IconCloud size={10} />}
										>
											{platform.deployment.provider.replaceAll('_', ' ')}
										</Badge>
									) : null}
									{platform?.deployment.ci ? (
										<Badge size="xs" variant="light" color="violet">
											CI
										</Badge>
									) : null}
								</Group>
							) : null}
						</Stack>
						<Group gap={4} wrap="nowrap">
							<OptionalRefreshButton isEn={isEn} />
							<DiagnosticsCopyButton
								isEn={isEn}
								runtimeLabel={runtimeLabel}
								mode={platform?.mode}
								platform={platform?.platform}
								provider={platform?.deployment.provider}
								snapshot={snapshot}
								error={error}
							/>
						</Group>
					</Group>

					{/* Section 2: Development HMR */}
					{showHmrSection ? (
						<>
							<Divider />
							<Stack gap={6}>
								<Group justify="space-between" gap="xs">
									<Text fw={600} size="xs" c="dimmed" tt="uppercase" lts="0.04em">
										{isEn ? 'Development HMR' : '开发热更新'}
									</Text>
									{snapshot ? (
										<Badge size="xs" color={color} variant="light">
											{isEn ? `Batch #${snapshot.sequence}` : `批次 #${snapshot.sequence}`}
										</Badge>
									) : (
										<Badge size="xs" color={ready ? 'teal' : 'gray'} variant="light">
											{ready ? (isEn ? 'Ready' : '就绪') : isEn ? 'Connecting' : '连接中'}
										</Badge>
									)}
								</Group>
								<Text size="xs">
									{error ??
										(isEn
											? failed
												? 'Startup or recovery failed; no application host is currently running. Fix the error to retry automatically.'
												: updating
													? preparing
														? 'Preparing the new revision while the current version keeps serving.'
														: 'Switching runtime revision; some services may briefly be unavailable.'
													: restored
														? 'Restored service using the previous application definition. Check plugin status for details.'
														: retained
															? 'Update was not applied; the previous version continues serving. Fix the error to retry.'
															: hmrIssues
																? 'New revision applied with pending plugin issues. Check failing plugins or logs.'
																: snapshot
																	? 'Latest batch applied cleanly.'
																	: 'Connected to update stream; no updates recorded yet.'
											: failed
												? '本次启动或补偿失败，当前没有可用的应用宿主。修正错误后会自动重试。'
												: updating
													? preparing
														? '正在准备新版本，当前版本继续提供服务。'
														: '正在切换运行版本，部分服务可能暂时不可用。'
													: restored
														? '已使用上一应用定义重新建立服务，具体可用性请查看插件状态。'
														: retained
															? '本次更新未应用，上一版本继续提供服务。修正错误后会自动重试。'
															: hmrIssues
																? '新版本已应用，但部分插件存在启动或装配异常。'
																: snapshot
																	? '最近批次已顺利应用。'
																	: '更新通道已连接，暂无热更新记录。')}
								</Text>
								{snapshot ? (
									<Text size="xs" c="dimmed">
										{snapshot.phase ? phases[snapshot.phase] : isEn ? 'Completed' : '已完成'} ·{' '}
										{Math.round(snapshot.durationMs)} ms
										{snapshot.trigger ? ` · ${snapshot.trigger}` : ''}
									</Text>
								) : null}
								{snapshot?.error ? (
									<Stack gap={4}>
										<Text
											size="xs"
											c="red"
											ff="monospace"
											style={{
												whiteSpace: 'pre-wrap',
												overflowWrap: 'anywhere',
												maxHeight: 160,
												overflowY: 'auto',
												padding: '6px 8px',
												borderRadius: 6,
												background: 'var(--plx-raised)',
												border: '1px solid var(--plx-border)',
											}}
										>
											{snapshot.error.message}
										</Text>
										{snapshot.error.file ? (
											<Text
												size="xs"
												ff="monospace"
												c="dimmed"
												style={{ overflowWrap: 'anywhere' }}
											>
												{snapshot.error.file}
											</Text>
										) : null}
									</Stack>
								) : null}
								{(copyErrorText || navigation) && (
									<Group gap="xs" justify="flex-end">
										{copyErrorText ? (
											<CopyButton value={copyErrorText}>
												{({ copied, copy }) => (
													<Button
														size="compact-xs"
														variant="default"
														leftSection={copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
														onClick={copy}
													>
														{copied
															? isEn
																? 'Copied'
																: '已复制'
															: isEn
																? 'Copy error'
																: '复制错误'}
													</Button>
												)}
											</CopyButton>
										) : null}
										{navigation ? (
											<Button
												size="compact-xs"
												variant="light"
												leftSection={<IconTerminal2 size={12} />}
												onClick={() => {
													setOpened(false)
													navigation.navigate(hmrIssues ? '/logs?level=problems' : '/logs')
												}}
											>
												{isEn ? 'Open logs' : '查看日志'}
											</Button>
										) : null}
									</Group>
								)}
							</Stack>
						</>
					) : null}

					{/* Section 3: Host Maintenance Controls */}
					{(hasDeployment || hasPolicy) && (
						<>
							<Divider />
							<Stack gap={6}>
								<Text fw={600} size="xs" c="dimmed" tt="uppercase" lts="0.04em">
									{isEn ? 'Host Maintenance' : '宿主维护'}
								</Text>
								<Group gap="xs" grow>
									{hasDeployment && (
										<Button
											size="xs"
											variant={pendingDeploymentCount > 0 ? 'light' : 'default'}
											color={pendingDeploymentCount > 0 ? 'yellow' : undefined}
											leftSection={<IconFileDiff size={14} />}
											onClick={() => {
												setOpened(false)
												onOpenDeployment?.()
											}}
										>
											{pendingDeploymentCount > 0
												? isEn
													? `Deploy (${pendingDeploymentCount})`
													: `部署变更 (${pendingDeploymentCount})`
												: m['home.deploymentButton']({}, opts)}
										</Button>
									)}
									{hasPolicy && (
										<Button
											size="xs"
											variant="default"
											leftSection={<IconAdjustmentsHorizontal size={14} />}
											onClick={() => {
												setOpened(false)
												onOpenPolicy?.()
											}}
										>
											{m['home.policyButton']({}, opts)}
										</Button>
									)}
								</Group>
							</Stack>
						</>
					)}
				</Stack>
			</Popover.Dropdown>
		</Popover>
	)
}
