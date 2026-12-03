import { Result } from '@pluxel/core/better-result'
import type { CommandFailure } from '@pluxel/commands'
import type { CommandTarget } from '../commands/directory'
import type { CommandsService, HostCommandCall } from '../commands/service'
import { callerAuthority, dispatchAs } from '../commands/operation'
import { assertPermissionContext } from './context'
import type { Perm } from './token'

/** Bind an identity established by the entry point. Directory lookup and authorization happen on each call. */
export function bindCommandCaller(
	commands: Pick<CommandsService, typeof dispatchAs>,
	caller: Perm.Context,
) {
	assertPermissionContext(caller)
	return async (
		target: CommandTarget,
		input: unknown,
		run?: HostCommandCall,
	): Promise<Result<unknown, CommandFailure>> => {
		try {
			assertPermissionContext(caller)
		} catch (cause) {
			return Result.err({ code: 'INTERNAL', message: 'Command caller is unavailable', cause })
		}
		return commands[dispatchAs](callerAuthority, target, input, run, caller)
	}
}
