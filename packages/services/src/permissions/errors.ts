import { isTaggedError, TaggedError } from '@pluxel/core/better-result'

const ForbiddenErrorBase: ReturnType<typeof TaggedError<'ForbiddenError'>> =
	/* @__PURE__ */ TaggedError('ForbiddenError')
const PermissionEngineErrorBase: ReturnType<typeof TaggedError<'PermissionEngineError'>> =
	/* @__PURE__ */ TaggedError('PermissionEngineError')

/** A business operation was denied for the current caller. */
export class ForbiddenError extends ForbiddenErrorBase<{
	readonly message: string
	readonly retryable?: boolean | undefined
}> {
	static override is<C extends abstract new (...args: never[]) => object>(
		this: C,
		value: unknown,
	): value is InstanceType<C> {
		return (
			value instanceof this ||
			(Object.is(this, ForbiddenError) &&
				isTaggedError(value) &&
				value._tag === 'ForbiddenError' &&
				typeof value.message === 'string' &&
				(!('retryable' in value) ||
					value.retryable === undefined ||
					typeof value.retryable === 'boolean'))
		)
	}
}

/** Stable failure classification for service and provider reads. */
export class PermissionEngineError extends PermissionEngineErrorBase<{
	readonly reason: 'STALE_VIEW' | 'OVERLOADED' | 'POLICY_BUSY' | 'NOT_READY'
	readonly message: string
}> {
	constructor(reason: PermissionEngineError['reason'], message: string) {
		super({ reason, message })
	}
}
