import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
import type { PluginNodeAddress } from '@pluxel/core'
import type { QueryClient } from '@tanstack/react-query'
import {
	runtimeErrorMessage,
	type RuntimeManagementClient,
	type PluginControlBatchResult,
} from '../../runtime'
import { notifyAndRecord } from '../notifications/notifyBridge'
import { describePluginLifecycleOutcome } from './detail/controls/pluginControlModel'
import { describePluginControlBatchFailure } from './pluginControlBatchPresentation'
import { applyPluginLifecycleCommands, type PluginLifecycleCommand } from './pluginStatusActions'

export interface RunPluginLifecycleOptions {
	management: RuntimeManagementClient
	queryClient: QueryClient
	owner: PluginNodeAddress
	label: string
	command: PluginLifecycleCommand
	locale?: Locale
}

/**
 * Shared single-plugin lifecycle runner with unified `batch.ok` inspection,
 * localized outcome/failure notifications, and diagnostic recording.
 */
export async function executePluginLifecycleCommand({
	management,
	queryClient,
	owner,
	label,
	command,
	locale,
}: RunPluginLifecycleOptions): Promise<PluginControlBatchResult | undefined> {
	const opts = locale ? { locale } : {}
	try {
		const batch = await applyPluginLifecycleCommands(management, queryClient, [
			{ address: owner, command },
		])
		if (batch.ok === false) {
			const result = batch.results[0]
			notifyAndRecord({
				...(batch.status === 'applied-with-issues' &&
				result?.ok === false &&
				result.code === 'lifecycle_failed'
					? describePluginLifecycleOutcome(label, command, result, locale)
					: describePluginControlBatchFailure('lifecycle', batch, () => label, locale)),
				diagnosticText: JSON.stringify({ command, batch }, null, 2),
			})
			return batch
		}
		notifyAndRecord({
			...describePluginLifecycleOutcome(label, command, batch.results[0]!, locale),
			diagnosticText: JSON.stringify({ command, batch }, null, 2),
		})
		return batch
	} catch (error: unknown) {
		notifyAndRecord({
			title: m['plugin.lifecycleFailedTitle']({}, opts),
			message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
			color: 'red',
		})
		return undefined
	}
}
