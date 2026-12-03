import { coreContextScope } from '@pluxel/core/internal'
import type { Context } from '@pluxel/core'
import type { Result } from '@pluxel/core/better-result'

export interface CommandCaller {
	readonly subjectKey: string
	readonly signal?: AbortSignal
}

export interface HostCommandCall {
	readonly signal?: AbortSignal
	/** Absolute Unix timestamp. */
	readonly deadlineMs?: number
	readonly meta?: Readonly<Record<string, unknown>>
	readonly cli?: { readonly raw: string | readonly string[]; readonly route: string }
}

export interface HostCommandContext extends HostCommandCall {
	readonly signal: AbortSignal
}

interface PermissionRequirement {
	readonly kind: 'permission'
	readonly definition: string
	readonly action: string
	readonly scope?: { readonly key: string; readonly fromInput: string }
}

export interface OperationFailure {
	readonly code: 'FORBIDDEN' | 'TIMEOUT' | 'DEPENDENCY'
	readonly message: string
	readonly cause?: unknown
}

/** Only this package's identity adapter binds a caller using this authority. */
export const bindCaller = Symbol('Bind a command caller')
export const callerAuthority = Symbol('Verified caller')
export const operationIssuer = Symbol('Issue a protected operation')
export const runOperation = Symbol('Execute guarded command')

/** Only the integration that issues an operation supplies its admission and result projection. */
export abstract class CommandOperation<Input, Value, Error> {
	readonly #generation: Context

	protected constructor(
		issuer: typeof operationIssuer,
		owner: Context,
		readonly requirement: PermissionRequirement,
	) {
		if (issuer !== operationIssuer) throw new TypeError('Expected a service-issued operation')
		this.#generation = coreContextScope(owner)
	}

	static ownedBy(operation: unknown, publisher: Context) {
		return (
			typeof operation === 'object' &&
			operation !== null &&
			#generation in operation &&
			operation.#generation === coreContextScope(publisher)
		)
	}

	abstract readonly [runOperation]: <Output, PresentationError>(
		input: Input,
		caller: CommandCaller,
		run: HostCommandContext,
		present: (value: Result<Value, Error>) => Result<Output, PresentationError>,
	) => Promise<Result<Output, PresentationError | OperationFailure>>
}
