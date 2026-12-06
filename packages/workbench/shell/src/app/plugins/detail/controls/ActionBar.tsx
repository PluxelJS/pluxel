import { m } from '#i18n'
import { Badge, Button, Group, Switch, Text, Tooltip } from '@mantine/core'
import { useHotkeys } from '@mantine/hooks'
import { openConfirmModal } from '@mantine/modals'
import { IconPlayerPlay, IconPlayerStop, IconRotateClockwise } from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { formatPluginDefinitionReference, formatPluginNodeReference } from '@pluxel/core'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { notifyAndRecord } from '../../../notifications/notifyBridge'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../../../runtime'
import {
	applyPluginLifecycleCommand,
	setPluginAutoStart,
	type PluginLifecycleCommand,
} from '../../pluginStatusActions'
import { usePluginScope } from '../context'
import { usePluginOverview } from '../../pluginOverview'
import { describePluginPolicyTarget, readPluginPolicyTarget } from '../../pluginOverviewModel'
import { describePluginControlBatchFailure } from '../../pluginControlBatchPresentation'
import { PLUGIN_DETAIL_HOTKEYS, PLUGIN_DETAIL_HOTKEY_LABELS } from '../../../workbench/shortcuts'
import { describePluginControl, describePluginLifecycleOutcome } from './pluginControlModel'

export function ActionBar({ active = true }: { active?: boolean }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
	const management = useRuntimeManagementClient()
	const statePolicy = usePluginOverview().overview?.statePolicy
	const queryClient = useQueryClient()
	const { owner, pluginLabel, dependencyGraph, status, refetch } = usePluginScope()
	const autoStartPolicy = readPluginPolicyTarget(statePolicy, { field: 'autoStart', node: owner })
	const canWriteAutoStart = autoStartPolicy?.canWrite === true
	const autoStartPendingRef = useRef(false)
	const lifecyclePendingRef = useRef(false)
	const [autoStartPending, setAutoStartPending] = useState(false)
	const [lifecyclePending, setLifecyclePending] = useState<PluginLifecycleCommand | null>(null)
	const presentation = describePluginControl(status, lifecyclePending, locale)

	const performAutoStart = async (autoStart: boolean) => {
		if (autoStartPendingRef.current || !canWriteAutoStart || !statePolicy) return
		autoStartPendingRef.current = true
		setAutoStartPending(true)
		try {
			const batch = await setPluginAutoStart(
				management,
				queryClient,
				owner,
				autoStart,
				statePolicy.managedRevision,
			)
			if (batch.ok === false) {
				notifyAndRecord(
					describePluginControlBatchFailure('auto-start', batch, () => pluginLabel, locale),
				)
				return
			}
			notifyAndRecord({
				title: autoStart
					? m['plugin.autoStartEnabled']({}, opts)
					: m['plugin.autoStartDisabled']({}, opts),
				message: autoStart
					? m['plugin.autoStartEnabledMsg']({ label: pluginLabel }, opts)
					: m['plugin.autoStartDisabledMsg']({ label: pluginLabel }, opts),
				color: 'green',
				diagnosticText: JSON.stringify(batch, null, 2),
			})
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.autoStartUpdateFailed']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
			await refetch()
		} finally {
			autoStartPendingRef.current = false
			setAutoStartPending(false)
		}
	}

	const performLifecycleCommand = async (command: PluginLifecycleCommand) => {
		if (lifecyclePendingRef.current) return
		lifecyclePendingRef.current = true
		setLifecyclePending(command)
		try {
			const batch = await applyPluginLifecycleCommand(management, queryClient, owner, command)
			if (batch.ok === false) {
				const result = batch.results[0]
				notifyAndRecord({
					...(batch.status === 'applied-with-issues' &&
					result?.ok === false &&
					result.code === 'lifecycle_failed'
						? describePluginLifecycleOutcome(pluginLabel, command, result, locale)
						: describePluginControlBatchFailure('lifecycle', batch, () => pluginLabel, locale)),
					diagnosticText: JSON.stringify({ command, batch }, null, 2),
				})
				return
			}
			notifyAndRecord({
				...describePluginLifecycleOutcome(pluginLabel, command, batch.results[0]!, locale),
				diagnosticText: JSON.stringify({ command, batch }, null, 2),
			})
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['plugin.lifecycleFailedTitle']({}, opts),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
				color: 'red',
			})
			await refetch()
		} finally {
			lifecyclePendingRef.current = false
			setLifecyclePending(null)
		}
	}

	const handleLifecycleCommand = (command: PluginLifecycleCommand) => {
		if (command === 'stop') {
			const effectiveDependents = [...(dependencyGraph.detail?.dependents.effective ?? [])].filter(
				(dependent) => dependent.edge.mode === 'required',
			)
			if (effectiveDependents.length > 0) {
				openConfirmModal({
					title: m['plugin.stopConfirmTitle']({}, opts),
					children: (
						<Text size="sm">
							{m['plugin.stopConfirmBody']({ count: effectiveDependents.length }, opts)}
						</Text>
					),
					labels: {
						confirm: m['plugin.stopAction']({}, opts),
						cancel: m['actions.cancel']({}, opts),
					},
					confirmProps: { color: 'red' },
					onConfirm: () => void performLifecycleCommand(command),
				})
				return
			}
			void performLifecycleCommand(command)
			return
		}

		const unavailable = (dependencyGraph.detail?.required ?? []).filter((dependency) => {
			if (!dependency.provider || dependency.provider.state === 'absent') return true
			return dependency.provider.node.status.availability !== 'available'
		})
		if (unavailable.length === 0) {
			void performLifecycleCommand(command)
			return
		}
		openConfirmModal({
			title: m['plugin.depsUnavailableTitle']({}, opts),
			children: (
				<div>
					<div>{m['plugin.depsUnavailableBody']({}, opts)}</div>
					<div style={{ marginTop: 10 }}>
						{unavailable
							.map((item) => {
								if (!item.provider) return formatPluginDefinitionReference(item.edge.requirement)
								return item.provider.state === 'status'
									? item.provider.node.status.label.text
									: formatPluginNodeReference(item.provider.address)
							})
							.join(isEn ? ', ' : '，')}
					</div>
				</div>
			),
			labels: {
				confirm:
					command === 'restart'
						? m['plugin.continueRestart']({}, opts)
						: m['plugin.continueStart']({}, opts),
				cancel: m['actions.cancel']({}, opts),
			},
			onConfirm: () => void performLifecycleCommand(command),
		})
	}

	useHotkeys(
		active
			? [
					[
						PLUGIN_DETAIL_HOTKEYS.restartPlugin,
						(event: KeyboardEvent) => {
							event.preventDefault()
							if (!presentation.canStartOrRestart || status.lifecycleState !== 'running') return
							handleLifecycleCommand('restart')
						},
					],
				]
			: [],
	)

	const primaryIcon =
		presentation.primaryCommand === 'restart' ? (
			<IconRotateClockwise size={15} />
		) : (
			<IconPlayerPlay size={15} />
		)

	return (
		<Group gap="md" justify="flex-end" wrap="nowrap" className="plx-pluginWorkbench__actionBar">
			<Tooltip label={presentation.statusDescription}>
				<Badge variant="light" color={presentation.statusTone} radius="sm" size="sm">
					{presentation.statusLabel}
				</Badge>
			</Tooltip>
			<Tooltip
				label={
					autoStartPending
						? m['plugin.autoStartSaving']({}, opts)
						: `${presentation.autoStartDescription} · ${describePluginPolicyTarget(autoStartPolicy, locale)}`
				}
			>
				<Switch
					className="plx-pluginWorkbench__actionPolicy"
					size="sm"
					label={m['plugin.autoStart']({}, opts)}
					labelPosition="left"
					checked={status.autoStart}
					disabled={autoStartPending || !presentation.canChangeAutoStart || !canWriteAutoStart}
					aria-label={presentation.autoStartActionLabel}
					aria-busy={autoStartPending}
					onChange={(event) => void performAutoStart(event.currentTarget.checked)}
				/>
			</Tooltip>

			<Button.Group
				className="plx-pluginWorkbench__lifecycleActions"
				aria-label={isEn ? 'Current session lifecycle controls' : '当前会话生命周期操作'}
			>
				{presentation.showStop ? (
					<Button
						className="plx-pluginWorkbench__actionButton"
						variant="default"
						size="compact-sm"
						leftSection={<IconPlayerStop size={15} color="var(--mantine-color-red-4)" />}
						disabled={!presentation.canStop}
						onClick={() => handleLifecycleCommand('stop')}
					>
						{lifecyclePending === 'stop'
							? isEn
								? 'Stopping…'
								: '停止中…'
							: m['plugin.stopAction']({}, opts)}
					</Button>
				) : null}

				<Tooltip
					label={
						presentation.primaryCommand === 'restart'
							? `${presentation.primaryLabel} (${PLUGIN_DETAIL_HOTKEY_LABELS.restartPlugin})`
							: presentation.primaryLabel
					}
				>
					<Button
						className="plx-pluginWorkbench__actionButton"
						variant={presentation.running ? 'default' : 'filled'}
						color={presentation.running ? undefined : presentation.primaryTone}
						size="compact-sm"
						leftSection={primaryIcon}
						disabled={!presentation.canStartOrRestart}
						onClick={() => handleLifecycleCommand(presentation.primaryCommand)}
					>
						{lifecyclePending === presentation.primaryCommand
							? isEn
								? 'Working…'
								: '执行中…'
							: presentation.primaryLabel}
					</Button>
				</Tooltip>
			</Button.Group>
		</Group>
	)
}
