import { baseLocale, m, type Locale } from '#i18n'
import { pluginNodeAddressEqual } from '@pluxel/core'
import type {
	PluginControlMutationSuccess,
	PluginControlMutationFailure,
} from '@pluxel/services/management/client'
import type { PluginStatusEntry } from '../../pluginOverview'
import type { PluginLifecycleCommand } from '../../pluginStatusActions'

export type PluginControlPending = 'auto-start' | PluginLifecycleCommand | null

export type PluginStatusTone = 'green' | 'yellow' | 'gray' | 'red' | 'blue'

export type PluginLifecycleOutcomePresentation = Readonly<{
	title: string
	message: string
	color: 'green' | 'yellow' | 'red'
	diagnosticText?: string
}>

function activationReasonLabel(
	reason: Exclude<PluginStatusEntry['activationReason'], null>,
	locale: Locale,
): string {
	const opts = { locale }
	switch (reason) {
		case 'auto-start':
			return m['plugin.activation.autoStart']({}, opts)
		case 'session':
			return m['plugin.activation.session']({}, opts)
		case 'dependency':
			return m['plugin.activation.dependency']({}, opts)
	}
}

function sessionIntentLabel(intent: PluginStatusEntry['sessionIntent'], locale: Locale): string {
	const opts = { locale }
	switch (intent) {
		case 'inherit':
			return m['plugin.activation.sessionInherit']({}, opts)
		case 'run':
			return m['plugin.activation.sessionRun']({}, opts)
		case 'stop':
			return m['plugin.activation.sessionStop']({}, opts)
	}
}

export function describePluginControl(
	status: PluginStatusEntry,
	pending: PluginControlPending = null,
	locale: Locale = baseLocale,
) {
	const opts = { locale }
	const available = status.availability === 'available'
	const running = status.lifecycleState === 'running'
	const wantsRunning = status.desiredState === 'running'
	const failure = status.issues.find((issue) =>
		[
			'resolve-failed',
			'config-failed',
			'start-failed',
			'dependency-blocked',
			'drain-failed',
		].includes(issue.code),
	)
	const statusLabel = failure
		? failure.code === 'dependency-blocked'
			? m['plugin.status.dependencyBlocked']({}, opts)
			: failure.code === 'drain-failed'
				? m['plugin.status.drainFailed']({}, opts)
				: m['plugin.status.startFailed']({}, opts)
		: !available
			? m['plugin.status.unavailable']({}, opts)
			: running
				? m['plugin.status.running']({}, opts)
				: wantsRunning
					? m['plugin.status.waitingStart']({}, opts)
					: m['plugin.status.stopped']({}, opts)
	const statusTone: PluginStatusTone = failure
		? 'red'
		: !available
			? 'red'
			: running
				? 'green'
				: wantsRunning
					? 'yellow'
					: 'gray'
	const primaryCommand: PluginLifecycleCommand = running ? 'restart' : 'start'
	const primaryLabel = running
		? m['plugin.restartAction']({}, opts)
		: wantsRunning
			? m['plugin.retryStartAction']({}, opts)
			: m['plugin.startAction']({}, opts)
	const primaryTone = running ? 'blue' : wantsRunning ? 'orange' : 'green'

	return Object.freeze({
		available,
		running,
		wantsRunning,
		statusLabel,
		statusTone,
		statusDescription: failure
			? failure.message
			: !available
				? wantsRunning
					? m['plugin.activation.unavailableWantsRun']({}, opts)
					: m['plugin.activation.unavailableStopped']({}, opts)
				: running
					? m['plugin.activation.activatedBy'](
							{
								reason: status.activationReason
									? activationReasonLabel(status.activationReason, locale)
									: m['plugin.activation.runtime']({}, opts),
							},
							opts,
						)
					: wantsRunning
						? m['plugin.activation.wantsRunHint']({}, opts)
						: m['plugin.activation.stoppedHint']({}, opts),
		primaryCommand,
		primaryLabel,
		primaryTone,
		showStop: running || wantsRunning,
		canStartOrRestart: available && pending === null,
		canStop: pending === null && (running || wantsRunning),
		canChangeAutoStart: available || status.autoStart,
		autoStartActionLabel: status.autoStart
			? m['plugin.activation.autoStartOffAction']({}, opts)
			: m['plugin.activation.autoStartOnAction']({}, opts),
		autoStartDescription: status.autoStart
			? m['plugin.activation.autoStartOnDesc']({}, opts)
			: m['plugin.activation.autoStartOffDesc']({}, opts),
		sessionIntentLabel: sessionIntentLabel(status.sessionIntent, locale),
		desiredStateLabel: wantsRunning
			? m['plugin.activation.desiredRun']({}, opts)
			: m['plugin.activation.desiredStop']({}, opts),
		activationReasonLabel: status.activationReason
			? activationReasonLabel(status.activationReason, locale)
			: m['common.none']({}, opts),
	})
}

export function describePluginLifecycleOutcome(
	pluginLabel: string,
	command: PluginLifecycleCommand,
	result:
		| PluginControlMutationSuccess
		| Extract<PluginControlMutationFailure, { code: 'lifecycle_failed' }>,
	locale: Locale = baseLocale,
): PluginLifecycleOutcomePresentation {
	const opts = { locale }
	const report = result.report.core
	const issue =
		report.status === 'committed'
			? (report.summary.lifecycleReport.issues.find((candidate) =>
					pluginNodeAddressEqual(candidate.plugin, result.address),
				) ?? report.summary.lifecycleReport.issues[0])
			: undefined
	if (result.ok === false) {
		const detail =
			issue?.error?.message ||
			issue?.message ||
			result.report.reconciliation[0]?.message ||
			result.error
		const partPath = issue?.error?.partPath
		const sep = locale === 'en' ? ': ' : '：'
		const partSuffix = partPath?.length
			? locale === 'en'
				? ` (PluginPart: ${partPath.join(' / ')})`
				: `（PluginPart：${partPath.join(' / ')}）`
			: ''
		return Object.freeze({
			title:
				command === 'stop'
					? m['plugin.outcome.stopError']({}, opts)
					: command === 'restart'
						? m['plugin.outcome.restartFailed']({}, opts)
						: m['plugin.outcome.startFailed']({}, opts),
			message: `${pluginLabel}${sep}${detail}${partSuffix}`,
			color: 'red',
			diagnosticText: JSON.stringify(
				{
					command,
					address: result.address,
					report: result.report,
				},
				null,
				2,
			),
		})
	}

	const expectedRunning = command !== 'stop'
	const running = result.control.lifecycleState === 'running'
	if (running !== expectedRunning) {
		return Object.freeze({
			title: m['plugin.outcome.unconvergedTitle']({}, opts),
			message: running
				? m['plugin.outcome.unconvergedRunning']({ label: pluginLabel }, opts)
				: m['plugin.outcome.unconvergedStopped']({ label: pluginLabel }, opts),
			color: 'yellow',
		})
	}

	return Object.freeze({
		title:
			command === 'stop'
				? m['plugin.outcome.stopped']({}, opts)
				: command === 'restart'
					? m['plugin.outcome.restarted']({}, opts)
					: m['plugin.outcome.started']({}, opts),
		message: pluginLabel,
		color: 'green',
	})
}
