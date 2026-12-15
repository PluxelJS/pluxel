import type { PluginNodeAddress } from '@pluxel/core'
import type { QueryClient } from '@tanstack/react-query'
import type { PluginControlBatchResult, RuntimeManagementClient } from '../../runtime'
import { refreshPluginReadModels } from './pluginReadModels'

export type PluginLifecycleCommand = 'start' | 'stop' | 'restart'

async function runControlBatch(
	queryClient: QueryClient,
	submit: () => Promise<PluginControlBatchResult>,
	expectedCount: number,
	mismatchMessage: string,
): Promise<PluginControlBatchResult> {
	// An interrupted or malformed reply leaves the outcome unknown. Never retry the command.
	let refresh = true
	try {
		const batch = await submit()
		if ('code' in batch && batch.code === 'invalid_input') {
			refresh = false
			return batch
		}
		if (batch.results.length !== expectedCount) throw new Error(mismatchMessage)
		refresh =
			batch.status !== 'rejected' ||
			batch.results.some((result) => result.ok === false && result.code === 'revision_conflict')
		return batch
	} finally {
		// Query errors belong to the affected views. Preserve the original receipt or error.
		if (refresh) await Promise.allSettled([refreshPluginReadModels(queryClient)])
	}
}

export function setPluginAutoStarts(
	client: RuntimeManagementClient,
	queryClient: QueryClient,
	actions: readonly Readonly<{ address: PluginNodeAddress; autoStart: boolean }>[],
	expectedManagedRevision: string,
): Promise<PluginControlBatchResult> {
	return runControlBatch(
		queryClient,
		() => client.plugins.setAutoStart(actions, { expectedManagedRevision }),
		actions.length,
		'运行时返回的自动启动策略结果数量与请求不一致',
	)
}

export function applyPluginLifecycleCommands(
	client: RuntimeManagementClient,
	queryClient: QueryClient,
	commands: readonly Readonly<{
		address: PluginNodeAddress
		command: PluginLifecycleCommand
	}>[],
): Promise<PluginControlBatchResult> {
	return runControlBatch(
		queryClient,
		() => client.plugins.applyLifecycleCommands(commands),
		commands.length,
		'运行时返回的生命周期命令结果数量与请求不一致',
	)
}
