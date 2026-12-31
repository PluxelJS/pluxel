import { createScriptControlClient } from '@pluxel/host/internal/agent/transport'
import type { ScriptControlClient, ScriptTargetDescription } from '@pluxel/host/script-control'
import { ScriptExecutionError } from '@pluxel/host/internal/agent/runtime'
import { connectRuntimeTarget } from './remote'
import type { HostCredentials } from './contracts'

export interface ScriptConnection extends Disposable {
	readonly control: ScriptControlClient
	readonly description: ScriptTargetDescription
}

/** Execution requires its separate grant; read-only Management does not. */
export async function connectScriptTarget(
	options: Readonly<{
		endpoint: string
		credentials?: HostCredentials
		instanceId?: string
		signal?: AbortSignal
	}>,
): Promise<ScriptConnection> {
	const connection = await connectRuntimeTarget(options)
	let control: ScriptControlClient | undefined
	try {
		if (!connection.execution)
			throw new ScriptExecutionError(
				'execution_disabled',
				'This Host has not enabled trusted script execution',
			)
		control = createScriptControlClient(connection.execution.dup(), {
			instanceId: options.instanceId,
		})
		const description = await control.describe(
			options.signal ? { signal: options.signal } : undefined,
		)
		return {
			control,
			description,
			[Symbol.dispose]() {
				try {
					control?.[Symbol.dispose]()
				} finally {
					connection[Symbol.dispose]()
				}
			},
		}
	} catch (error) {
		try {
			control?.[Symbol.dispose]()
		} finally {
			connection[Symbol.dispose]()
		}
		throw error
	}
}
