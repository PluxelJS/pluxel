import { m } from '#i18n'
import {
	ActionIcon,
	Badge,
	Button,
	CopyButton,
	DataList,
	Group,
	Paper,
	Stack,
	Text,
	Tooltip,
} from '@mantine/core'
import {
	IconAlertTriangle,
	IconCheck,
	IconChevronDown,
	IconChevronUp,
	IconCopy,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import type { PluginStatusEntry } from '../../pluginOverview'
import { describePluginRuntime } from '../../pluginExecutionPresentation'
import { describePluginControl } from '../controls/pluginControlModel'

const diagnosticStyles = {
	item: { gap: 'var(--mantine-spacing-xs)' },
	itemLabel: { flexShrink: 0, whiteSpace: 'nowrap' },
	itemValue: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' },
} as const
const summaryStyles = {
	...diagnosticStyles,
	item: { ...diagnosticStyles.item, alignItems: 'center' },
	itemValue: { flex: 1, minWidth: 0 },
} as const

export function PluginRuntimeSummaryCard({
	status,
	description,
}: {
	status: PluginStatusEntry
	description?: string
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const sep = locale === 'en' ? '; ' : '；'
	const control = describePluginControl(status, null, locale)
	const { canonicalReference, definition, execution, recentUpdate } = describePluginRuntime(
		status,
		locale,
	)
	const updateWarning = recentUpdate.warning
	const [noticesExpanded, setNoticesExpanded] = useState(false)
	const blockingIssueCodes = new Set([
		'resolve-failed',
		'config-failed',
		'start-failed',
		'dependency-blocked',
		'drain-failed',
		'attachment-setup-failed',
		'attachment-cleanup-failed',
	])
	const blockingIssues = status.issues.filter((issue) => blockingIssueCodes.has(issue.code))
	const nonBlockingIssues = status.issues.filter((issue) => !blockingIssueCodes.has(issue.code))
	const hasVerboseNotices = nonBlockingIssues.some(
		(issue) => issue.message.length > 180 || issue.message.includes('\n'),
	)
	const copyableBlockingText = blockingIssues.map((issue) => issue.message).join('\n\n')
	const copyableNoticeText = nonBlockingIssues.map((issue) => issue.message).join('\n\n')
	const copyableUpdateText = recentUpdate.details.join('\n')
	const diagnostic = JSON.stringify(
		{
			reference: canonicalReference,
			execution: status.execution,
			recentUpdate: status.recentUpdate
				? {
						batch: status.recentUpdate.batch,
						lifecycle: status.recentUpdate.lifecycle
							? {
									issues: status.recentUpdate.lifecycle.issues.map(
										({ phase, kind, blockedBy }) => ({ phase, kind, blockedBy }),
									),
								}
							: null,
					}
				: null,
			autoStart: status.autoStart,
			sessionIntent: status.sessionIntent,
			desiredState: status.desiredState,
			activationReason: status.activationReason,
			lifecycleState: status.lifecycleState,
			availability: status.availability,
			issueCodes: status.issues.map((issue) => issue.code),
		},
		null,
		2,
	)

	return (
		<Paper withBorder p="xs" bg="var(--plx-raised)" miw={0}>
			<Stack gap="xs" miw={0}>
				{description ? (
					<Text size="xs" c="dimmed">
						{description}
					</Text>
				) : null}
				<DataList
					size="xs"
					gap={2}
					labelWidth={locale === 'en' ? '3.5em' : '2.25em'}
					styles={summaryStyles}
					aria-label={m['plugin.summaryAria']({}, opts)}
				>
					<SummaryRow label={m['plugin.summaryStatus']({}, opts)}>
						<Group gap={0}>
							<Tooltip
								label={`${control.desiredStateLabel}${sep}${control.sessionIntentLabel}${sep}${control.activationReasonLabel}`}
							>
								<Badge size="xs" variant="light" color={control.statusTone}>
									{control.statusLabel}
								</Badge>
							</Tooltip>
						</Group>
					</SummaryRow>
					<SummaryRow label={m['plugin.summarySource']({}, opts)}>
						<Group gap={4} wrap="nowrap">
							<Tooltip label={definition.detailLabel} multiline maw={360}>
								<Text size="xs" miw={0} truncate="end">
									{definition.compactLabel}
								</Text>
							</Tooltip>
							<CopyButton value={canonicalReference}>
								{({ copied, copy }) => (
									<Tooltip
										label={
											copied
												? m['plugin.summaryCopiedRef']({}, opts)
												: m['plugin.summaryCopyRef']({}, opts)
										}
									>
										<ActionIcon
											size="xs"
											variant="subtle"
											color="gray"
											style={{ flexShrink: 0 }}
											aria-label={m['plugin.summaryCopyRef']({}, opts)}
											onClick={copy}
										>
											{copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
										</ActionIcon>
									</Tooltip>
								)}
							</CopyButton>
						</Group>
					</SummaryRow>
				</DataList>

				{updateWarning ? (
					<Group
						gap={6}
						wrap="nowrap"
						align="flex-start"
						className="plx-pluginWorkbench__statusIssues"
						role="status"
					>
						<IconAlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
						<Text size="xs" c={recentUpdate.tone}>
							{recentUpdate.label}
						</Text>
					</Group>
				) : null}
				{recentUpdate.details.length > 0 ? (
					<div className="plx-pluginWorkbench__issueBlock" data-tone="warning">
						<Group justify="space-between" gap="xs" wrap="nowrap" mb={4}>
							<Text size="xs" fw={600} c="dimmed">
								{m['plugin.summaryLastUpdateNote']({}, opts)}
							</Text>
							<CopyButton value={copyableUpdateText}>
								{({ copied, copy }) => (
									<Tooltip
										label={
											copied ? m['common.copied']({}, { locale }) : m['common.copy']({}, { locale })
										}
									>
										<ActionIcon
											size="xs"
											variant="subtle"
											color="gray"
											aria-label={m['plugin.copyUpdateDetails']({}, { locale })}
											onClick={copy}
										>
											{copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
										</ActionIcon>
									</Tooltip>
								)}
							</CopyButton>
						</Group>
						<div className="plx-pluginWorkbench__issueScroll">
							<Stack gap={4}>
								{recentUpdate.details.map((detail, index) => (
									<Text
										key={index}
										size="xs"
										style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
									>
										{detail}
									</Text>
								))}
							</Stack>
						</div>
					</div>
				) : null}

				{blockingIssues.length > 0 ? (
					<div className="plx-pluginWorkbench__statusIssues" data-severity="error">
						<Group justify="space-between" gap="xs" wrap="nowrap" mb={4}>
							<Group gap={5} wrap="nowrap">
								<IconAlertTriangle size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
								<Text size="xs" fw={650} c="red">
									{blockingIssues.length > 1
										? m['plugin.blockingErrorCount']({ count: blockingIssues.length }, opts)
										: m['plugin.blockingError']({}, opts)}
								</Text>
							</Group>
							<CopyButton value={copyableBlockingText}>
								{({ copied, copy }) => (
									<Tooltip
										label={
											copied
												? m['common.copied']({}, { locale })
												: m['plugin.copyError']({}, { locale })
										}
									>
										<ActionIcon
											size="xs"
											variant="subtle"
											color="gray"
											aria-label={m['plugin.copyError']({}, { locale })}
											onClick={copy}
										>
											{copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
										</ActionIcon>
									</Tooltip>
								)}
							</CopyButton>
						</Group>
						<div className="plx-pluginWorkbench__issueScroll">
							<Stack gap={4}>
								{blockingIssues.map((issue) => (
									<Text
										key={issue.id}
										size="xs"
										style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
									>
										{issue.message}
									</Text>
								))}
							</Stack>
						</div>
					</div>
				) : null}

				{nonBlockingIssues.length > 0 ? (
					<div className="plx-pluginWorkbench__statusIssues">
						<Group justify="space-between" gap="xs" wrap="nowrap" mb={4}>
							<Text size="xs" fw={600} c="dimmed">
								{m['plugin.diagnostics']({ count: nonBlockingIssues.length }, { locale })}
							</Text>
							<Group gap={4} wrap="nowrap">
								{hasVerboseNotices && (
									<Button
										size="compact-xs"
										variant="subtle"
										color="gray"
										rightSection={
											noticesExpanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />
										}
										onClick={() => setNoticesExpanded((v) => !v)}
									>
										{noticesExpanded
											? m['plugin.collapse']({}, { locale })
											: m['plugin.expand']({}, { locale })}
									</Button>
								)}
								<CopyButton value={copyableNoticeText}>
									{({ copied, copy }) => (
										<Tooltip
											label={
												copied
													? m['common.copied']({}, { locale })
													: m['common.copy']({}, { locale })
											}
										>
											<ActionIcon
												size="xs"
												variant="subtle"
												color="gray"
												aria-label={m['notifications.copyDiagnostics']({}, { locale })}
												onClick={copy}
											>
												{copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
											</ActionIcon>
										</Tooltip>
									)}
								</CopyButton>
							</Group>
						</Group>
						<div
							className="plx-pluginWorkbench__issueScroll"
							style={
								hasVerboseNotices && !noticesExpanded
									? { maxHeight: 72 }
									: noticesExpanded
										? { maxHeight: 320 }
										: undefined
							}
						>
							<Stack gap={4}>
								{nonBlockingIssues.map((issue) => (
									<Text
										key={issue.id}
										size="xs"
										style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
									>
										{issue.message}
									</Text>
								))}
							</Stack>
						</div>
					</div>
				) : null}

				<details className="plx-pluginWorkbench__diagnostics" key={canonicalReference}>
					<summary>{m['plugin.summaryDiagnostics']({}, opts)}</summary>
					<Stack gap="xs" mt="xs" align="flex-start">
						<DataList
							size="xs"
							gap={4}
							labelWidth={locale === 'en' ? '5.5em' : '4.25em'}
							styles={diagnosticStyles}
							w="100%"
						>
							<SummaryRow label={m['plugin.summaryRef']({}, opts)}>{canonicalReference}</SummaryRow>
							<SummaryRow label={m['plugin.summaryExecution']({}, opts)}>
								{execution.currentLabel} · {execution.artifactLabel}
							</SummaryRow>
							<SummaryRow label={m['plugin.summaryUpdate']({}, opts)}>
								{execution.updateLabel}
							</SummaryRow>
							<SummaryRow label={m['plugin.summarySession']({}, opts)}>
								{control.sessionIntentLabel} · {control.activationReasonLabel}
							</SummaryRow>
							<SummaryRow label={m['plugin.summaryBoot']({}, opts)}>
								{status.autoStart
									? m['plugin.summaryAutoStartOn']({}, opts)
									: m['plugin.summaryAutoStartOff']({}, opts)}{' '}
								· {control.desiredStateLabel}
							</SummaryRow>
							{status.recentUpdate ? (
								<SummaryRow label={m['plugin.summaryLastUpdate']({}, opts)}>
									{recentUpdate.label}
									{recentUpdate.meta ? ` · ${recentUpdate.meta}` : ''}
								</SummaryRow>
							) : null}
							{recentUpdate.batchLabel ? (
								<SummaryRow label={m['plugin.summaryUpdateBatch']({}, opts)}>
									{recentUpdate.batchLabel}
								</SummaryRow>
							) : null}
						</DataList>
						<CopyButton value={diagnostic}>
							{({ copied, copy }) => (
								<Button size="compact-xs" variant="subtle" onClick={copy}>
									{copied
										? m['plugin.summaryCopiedDiag']({}, opts)
										: m['plugin.summaryCopyDiag']({}, opts)}
								</Button>
							)}
						</CopyButton>
					</Stack>
				</details>
			</Stack>
		</Paper>
	)
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<DataList.Item>
			<DataList.ItemLabel>{label}</DataList.ItemLabel>
			<DataList.ItemValue>{children}</DataList.ItemValue>
		</DataList.Item>
	)
}
