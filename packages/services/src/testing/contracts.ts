import type { Commands } from '@pluxel/commands/pluxel'
import type { PluginTestTarget } from '@pluxel/core/internal/test'
import type { PluginConfigChange } from '@pluxel/core'
import type { HostOperationOptions, HostPluginConfigResult } from '@pluxel/host'

export interface ServiceConfigTestDriver<TTarget extends PluginTestTarget = PluginTestTarget> {
	/**
	 * Applies an atomic set/remove change through the production persistence and running-generation
	 * notification path. Fixture bootstrap config belongs on `host.start()` instead.
	 */
	patch(
		target: TTarget,
		patch: PluginConfigChange,
		options?: HostOperationOptions,
	): Promise<HostPluginConfigResult>
}

export interface ServiceHttpTestDriver {
	/** Logical in-process origin. It is not backed by a listening socket. */
	readonly origin: 'http://local.test'
	/** Dispatches through the production immutable Host HTTP directory. */
	fetch(input: Request | URL | string, init?: RequestInit): Promise<Response>
}

export type ServiceCommandsTestDriver = Pick<Commands, 'execute' | 'capture' | 'snapshot'>
