import { bindCaller, callerAuthority } from '../commands/operation'
import { assertPermissionContext } from './context'
import type { Perm } from './token'

/** Bind an identity established by the entry point. Directory lookup and authorization happen on each call. */
export function bindCommandCaller<Invoke>(
	commands: {
		[bindCaller](authority: typeof callerAuthority, currentCaller: () => Perm.Context): Invoke
	},
	caller: Perm.Context,
): Invoke {
	assertPermissionContext(caller)
	return commands[bindCaller](callerAuthority, () => {
		assertPermissionContext(caller)
		return caller
	})
}
