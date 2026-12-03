import { coreContextScope } from '@pluxel/core/internal'
import type { Context } from '@pluxel/core'
import type { CommandFailure, Result } from '@pluxel/commands'
import type { PublishedCommandDescriptor } from '@pluxel/commands/internal'
import type { CommandCaller } from './directory'
import type { HostCommandContext } from './service'

/** Only this package's identity adapter issues a dispatch carrying this authority. */
export const dispatchAs = Symbol('Dispatch with a bound caller')
export const callerAuthority = Symbol('Verified caller')
export const operationIssuer = Symbol('Issue a protected operation')
export const runOperation = Symbol('Execute guarded command')

/** Only the integration that issues an operation supplies its admission and result projection. */
export abstract class CommandOperation<Input, Value, Error> {
	readonly #generation: Context

	protected constructor(
		issuer: typeof operationIssuer,
		owner: Context,
		readonly requirement: Extract<PublishedCommandDescriptor['access'], { kind: 'permission' }>,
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

	abstract readonly [runOperation]: <Output>(
		input: Input,
		caller: CommandCaller,
		run: HostCommandContext,
		present: (value: Result<Value, Error>) => Result<Output, CommandFailure>,
	) => Promise<Result<Output, CommandFailure>>
}
