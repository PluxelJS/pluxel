import { formatPluginDefinitionReference, type Context } from '@pluxel/core'
import { enterOwnerInvocation, ownerInvocationLifetime } from '@pluxel/core/internal'
import { Result } from '@pluxel/core/better-result'
import {
	CommandOperation,
	operationIssuer,
	runOperation,
	type CommandCaller,
	type HostCommandContext,
	type OperationFailure,
} from '../commands/operation'
import type { ScopeValue } from './codec'
import { assertPermissionContext, replaceContextSignal, throwIfSignalAborted } from './context'
import { PermissionEngineError, type Perm } from './token'

type Resource<I> = {
	[K in keyof I & string]-?: Pick<I, K> extends Required<Pick<I, K>>
		? I[K] extends string
			? { key: Perm.ScopeRef<string>; fromInput: K }
			: I[K] extends number
				? { key: Perm.ScopeRef<number>; fromInput: K }
				: I[K] extends bigint
					? { key: Perm.ScopeRef<bigint>; fromInput: K }
					: never
		: never
}[keyof I & string]

export type OperationBody = (
	input: any,
	run: HostCommandContext,
) => Result<unknown, unknown> | Promise<Result<unknown, unknown>>
type Input<F extends OperationBody> = Parameters<F>[0]
type Value<F extends OperationBody> = Extract<Awaited<ReturnType<F>>, { status: 'ok' }>['value']
type Failure<F extends OperationBody> = Extract<
	Awaited<ReturnType<F>>,
	{ status: 'error' }
>['error']

export interface OperationConfig<F extends OperationBody> {
	readonly action: Perm.Handle
	readonly scope?: Resource<Input<NoInfer<F>>>
	readonly execute: F
}

const deadlineReached = Symbol('Operation deadline reached')
const refused = Object.freeze({ code: 'FORBIDDEN' as const, message: 'Permission denied' })

class ProtectedOperation<F extends OperationBody> extends CommandOperation<
	Input<F>,
	Value<F>,
	Failure<F>
> {
	readonly #owner: Context
	readonly #action: Perm.Handle
	readonly #resource?: { readonly key: Perm.ScopeRef<ScopeValue>; readonly field: keyof Input<F> }
	readonly #access: (caller: Perm.Context) => Promise<Perm.Access<Perm.CheckTarget>>
	readonly #execute: F

	constructor(
		issuer: typeof operationIssuer,
		owner: Context,
		config: OperationConfig<F>,
		access: (caller: Perm.Context) => Promise<Perm.Access<Perm.CheckTarget>>,
	) {
		const { action, scope, execute } = config
		if (typeof execute !== 'function')
			throw new TypeError('Expected a protected operation implementation')
		if (scope && (typeof scope.fromInput !== 'string' || !scope.fromInput))
			throw new TypeError('Expected a resource input field')
		super(
			issuer,
			owner,
			Object.freeze({
				kind: 'permission',
				definition: formatPluginDefinitionReference(action.definition),
				action: action.action,
				...(scope && {
					scope: Object.freeze({ key: scope.key.scopeId, fromInput: scope.fromInput }),
				}),
			}),
		)
		this.#owner = owner
		this.#action = action
		if (scope)
			this.#resource = { key: scope.key as Perm.ScopeRef<ScopeValue>, field: scope.fromInput }
		this.#execute = execute
		this.#access = access
		Object.freeze(this)
	}

	async #apply<T, E>(
		input: Input<F>,
		caller: Perm.Context,
		run: HostCommandContext,
		present: (result: Result<Value<F>, Failure<F>>) => Result<T, E>,
		checkFailed: (cause: unknown) => Result<never, E>,
	) {
		// Capture the same resource for the decision and the body before awaiting the provider.
		const resource = this.#resource
		const admitted = resource ? Object.freeze({ ...input }) : input
		const base = replaceContextSignal(caller, run.signal)
		const scoped = resource ? base.with(resource.key, admitted[resource.field] as ScopeValue) : base
		try {
			const view = await this.#access(scoped)
			const allowed = view.can(this.#action)
			const fresh = view.isFresh
			throwIfSignalAborted(run.signal)
			if (run.deadlineMs !== undefined && Date.now() >= run.deadlineMs) throw deadlineReached
			if (!fresh)
				throw new PermissionEngineError('STALE_VIEW', 'Permission changed during admission')
			if (!allowed) return Result.err(refused)
		} catch (cause) {
			throwIfSignalAborted(run.signal)
			return checkFailed(cause)
		}
		// Enter the body in the same turn as the final admission check.
		const result = await this.#execute(admitted, run)
		return present(result as Result<Value<F>, Failure<F>>)
	}

	async execute(
		input: Input<F>,
		caller: Perm.Context,
	): Promise<Result<Value<F>, Failure<F> | typeof refused>> {
		assertPermissionContext(caller)
		throwIfSignalAborted(caller.signal)
		if (ownerInvocationLifetime(this.#owner).closed) return Result.err(refused)
		const lease = enterOwnerInvocation(this.#owner, caller.signal)
		try {
			return await this.#apply(
				input,
				caller,
				{ signal: lease.signal },
				(result) => result,
				(cause) => {
					throw cause
				},
			)
		} finally {
			lease.dispose()
		}
	}

	readonly [runOperation] = <T, E>(
		input: Input<F>,
		caller: CommandCaller,
		run: HostCommandContext,
		present: (value: Result<Value<F>, Failure<F>>) => Result<T, E>,
	): Promise<Result<T, E | OperationFailure>> => {
		assertPermissionContext(caller)
		return this.#apply<T, E | OperationFailure>(input, caller, run, present, (cause) => {
			if (cause === deadlineReached)
				return Result.err({ code: 'TIMEOUT', message: 'Command timed out' })
			if (cause instanceof PermissionEngineError)
				return Result.err({ code: 'DEPENDENCY', message: 'Permission check unavailable', cause })
			throw cause
		})
	}
}

export type { ProtectedOperation }

// Keep the freeze with the constructor so token-only imports can discard both.
export const ProtectedOperationConstructor = /* @__PURE__ */ (() => {
	Object.freeze(ProtectedOperation.prototype)
	return ProtectedOperation
})()
