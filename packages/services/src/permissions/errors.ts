import { TaggedError } from '@pluxel/core/better-result'

const PermissionEngineErrorBase: ReturnType<typeof TaggedError<'PermissionEngineError'>> =
	/* @__PURE__ */ TaggedError('PermissionEngineError')

/** Stable failure classification for service and provider reads. */
export class PermissionEngineError extends PermissionEngineErrorBase<{
	readonly reason: 'not_ready' | 'stale_view' | 'overloaded' | 'policy_busy'
	readonly message: string
}> {
	override readonly name = 'PermissionEngineError'
	readonly code = 'permission_engine'
}
