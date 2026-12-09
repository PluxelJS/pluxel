import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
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

function updatePhaseLabel(
	phase: NonNullable<RuntimeUpdateSnapshot['phase']>,
	locale: Locale,
): string {
	const opts = { locale }
	switch (phase) {
		case 'evaluate':
			return m['hmr.phaseEvaluate']({}, opts)
		case 'artifacts':
			return m['hmr.phaseArtifacts']({}, opts)
		case 'inject':
			return m['hmr.phaseInject']({}, opts)
		case 'commit':
			return m['hmr.phaseCommit']({}, opts)
		case 'lifecycle':
			return m['hmr.phaseLifecycle']({}, opts)
		case 'application-reload':
			return m['hmr.phaseApplicationReload']({}, opts)
	}
}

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

function RefreshRuntimeButton({
	locale,
	onRefreshed,
}: {
	locale: Locale
	onRefreshed?: () => void
}) {
	const opts = { locale }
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
	const label = m['hmr.refreshRuntimeSnapshot']({}, opts)
	return (
		<Tooltip label={label}>
			<ActionIcon
				size="sm"
				variant="subtle"
				color="gray"
				loading={refreshing}
				aria-label={label}
				onClick={() => void handleRefresh()}
			>
				<IconRefresh size={14} />
			</ActionIcon>
		</Tooltip>
	)
}

function OptionalRefreshButton({ locale }: { locale: Locale }) {
	const client = useOptionalRuntimeManagementClient()
	if (!client) return null
	return <RefreshRuntimeButton locale={locale} />
}

function DiagnosticsCopyButton({
	locale,
	runtimeLabel,
	mode,
	platform,
	provider,
	snapshot,
	error,
}: {
	locale: Locale
	runtimeLabel: string | null
	mode?: string
	platform?: string | null
	provider?: string | null
	snapshot: RuntimeUpdateSnapshot | null
	error: string | null
}) {
	const opts = { locale }
	const copyLabel = m['hmr.copyRuntimeDiagnostics']({}, opts)
	const copiedLabel = m['hmr.diagnosticsCopied']({}, opts)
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
				<Tooltip label={copied ? copiedLabel : copyLabel}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color={copied ? 'teal' : 'gray'}
						aria-label={copyLabel}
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

	const hasWarning = hmrIssues || pendingDeploymentCount > 0
	const color = hmrIssues || pendingDeploymentCount > 0 ? 'yellow' : updating ? 'blue' : 'teal'
	const tone = hasWarning ? 'warning' : updating ? 'info' : 'ok'

	const triggerLabel = hmrIssues
		? error
			? m['hmr.statusOffline']({}, opts)
			: failed
				? m['hmr.statusFailed']({}, opts)
				: m['hmr.statusIssues']({}, opts)
		: updating
			? snapshot?.phase
				? updatePhaseLabel(snapshot.phase, locale)
				: m['hmr.statusUpdating']({}, opts)
			: pendingDeploymentCount > 0
				? m['hmr.pendingDeploy']({ pendingDeploymentCount }, { locale })
				: isProd
					? m['hmr.host']({}, { locale })
					: snapshot
						? `HMR #${snapshot.sequence}`
						: ready
							? 'HMR'
							: m['hmr.host']({}, { locale })

	const copyErrorText = formatRuntimeUpdateError(snapshot, error)
	const ariaLabel = m['hmr.hostRuntimeStatus']({ triggerLabel }, { locale })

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
								{m['hmr.hostRuntime']({}, { locale })}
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
							<OptionalRefreshButton locale={locale} />
							<DiagnosticsCopyButton
								locale={locale}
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
										{m['hmr.developmentHmr']({}, { locale })}
									</Text>
									{snapshot ? (
										<Badge size="xs" color={color} variant="light">
											{m['hmr.batch']({ sequence: snapshot.sequence }, { locale })}
										</Badge>
									) : (
										<Badge size="xs" color={ready ? 'teal' : 'gray'} variant="light">
											{ready ? m['hmr.ready']({}, { locale }) : m['hmr.connecting']({}, { locale })}
										</Badge>
									)}
								</Group>
								<Text size="xs">
									{error ??
										(failed
											? m['hmr.descFailed']({}, opts)
											: updating
												? preparing
													? m['hmr.descPreparing']({}, opts)
													: m['hmr.descSwitching']({}, opts)
												: restored
													? m['hmr.descRestored']({}, opts)
													: retained
														? m['hmr.descRetained']({}, opts)
														: hmrIssues
															? m['hmr.descIssues']({}, opts)
															: snapshot
																? m['hmr.descClean']({}, opts)
																: m['hmr.descConnectedIdle']({}, opts))}
								</Text>
								{snapshot ? (
									<Text size="xs" c="dimmed">
										{snapshot.phase
											? updatePhaseLabel(snapshot.phase, locale)
											: m['hmr.completed']({}, { locale })}{' '}
										· {Math.round(snapshot.durationMs)} ms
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
															? m['common.copied']({}, { locale })
															: m['plugin.copyError']({}, { locale })}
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
												{m['plugin.openLogs']({}, { locale })}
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
									{m['hmr.hostMaintenance']({}, { locale })}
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
												? m['hmr.deploy']({ pendingDeploymentCount }, { locale })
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
