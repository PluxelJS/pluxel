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
import { IconAlertTriangle, IconCheck, IconCopy } from '@tabler/icons-react'
import type { ReactNode } from 'react'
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
		<Paper withBorder p="xs" bg="var(--plx-raised)">
			<Stack gap="xs">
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
					<Stack gap={4}>
						{recentUpdate.details.map((detail, index) => (
							<Text key={index} size="xs">
								{detail}
							</Text>
						))}
						<Text size="xs" c="dimmed">
							{m['plugin.summaryLastUpdateNote']({}, opts)}
						</Text>
					</Stack>
				) : null}

				{status.issues.length > 0 ? (
					<Stack gap={4} className="plx-pluginWorkbench__statusIssues">
						{status.issues.map((issue) => (
							<Text key={issue.id} size="xs">
								{issue.message}
							</Text>
						))}
					</Stack>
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
