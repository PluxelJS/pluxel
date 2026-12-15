import type { ArgValues } from 'gunshi'
import { ScriptExecutionError } from '@pluxel/host/internal/agent/protocol'
import type { HostConnectionTarget } from '../client'
import { readScriptCredentials } from './credentials'
import type { hostTargetArgs } from './manifest'

export async function readHostTarget(
	values: ArgValues<typeof hostTargetArgs>,
): Promise<HostConnectionTarget> {
	const { endpoint, root, profile, instance } = values
	if (endpoint === undefined) {
		if (values['credentials-file'] !== undefined)
			throw new ScriptExecutionError('invalid_input', '--credentials-file requires --endpoint')
		return { root, profile, instance }
	}
	if (root !== undefined || profile !== undefined || instance !== undefined)
		throw new ScriptExecutionError(
			'invalid_input',
			'--endpoint excludes --root, --profile and --instance',
		)
	return { endpoint, credentials: await readScriptCredentials(values['credentials-file']) }
}
