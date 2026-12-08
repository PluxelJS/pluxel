import { createCommandContextKey, type CommandContextKey } from '../internal/call-context'
import { assertPermissionContext, replaceContextSignal } from './context'
import { PermissionEngineError, type Perm } from './token'

/** Bind an authenticated or configured permission context to a call. */
export const permContext: CommandContextKey<Perm.Context> =
	/* @__PURE__ */ createCommandContextKey<Perm.Context>('permissions.context', {
		validate: assertPermissionContext,
		signal: (value) => value.signal,
		bind: (value, { signal }) => replaceContextSignal(value, signal),
		mapError: (error, dependencyError) =>
			error instanceof PermissionEngineError
				? dependencyError({ message: 'Permission check unavailable', cause: error })
				: undefined,
	})
