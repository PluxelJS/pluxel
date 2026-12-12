import { defineCallContext, type CallContextKey } from '@pluxel/core'
import { TaggedError } from '@pluxel/core/better-result'
import { assertPermissionContext, replaceContextSignal } from './context'
import { PermissionEngineError } from './errors'
import type { Perm } from './token'

class PermissionDependencyError extends TaggedError('DependencyError')<{
	readonly message: string
	readonly cause: PermissionEngineError
	readonly retryable: boolean
}> {
	override readonly name = 'DependencyError'
	readonly code = 'dependency'
}

/** Bind an authenticated or configured permission context to a call. */
export const permContext: CallContextKey<Perm.Context> =
	/* @__PURE__ */ defineCallContext<Perm.Context>('permissions.context', {
		validate: assertPermissionContext,
		signal: (value) => value.signal,
		bind: (value, { signal }) => replaceContextSignal(value, signal),
		mapError: (error) =>
			PermissionEngineError.is(error)
				? new PermissionDependencyError({
						message: 'Permission check unavailable',
						cause: error,
						retryable: error.reason !== 'not_ready',
					})
				: undefined,
	})
