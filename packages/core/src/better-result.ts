/** Shared Better Result types and runtime for Plugin APIs and Script SDK controls. */
import { isTaggedError, TaggedError } from 'better-result'

export * from 'better-result'

const ForbiddenErrorBase: ReturnType<typeof TaggedError<'ForbiddenError'>> =
	/* @__PURE__ */ TaggedError('ForbiddenError')

/** A business operation was denied for the current caller. */
export class ForbiddenError extends ForbiddenErrorBase<{
	readonly message: string
	readonly retryable?: boolean | undefined
}> {
	override readonly name = 'ForbiddenError'
	readonly code = 'forbidden'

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
