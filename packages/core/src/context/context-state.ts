import type { Context } from './Context'
import type { FsPromises, FsRequirement } from '../fs/service'
import type {
	ConsumerInvocationAdmission,
	OwnerInvocationAdmission,
} from '../internal/owner-invocations'

export type ContextState = {
	readonly scope: Context
	readonly owner: Context
	logger?: Context['logger']
	effects?: Context['effects']
	events?: Context['events']
	fs?: (requirement?: FsRequirement) => Promise<FsPromises>
	signal?: AbortSignal
	// Owner admission closes before cleanup. Outgoing calls stay available until cleanup finishes.
	ownerGate?: OwnerInvocationAdmission
	consumerGate?: ConsumerInvocationAdmission
	ownerCloseReason?: unknown
	consumerCloseReason?: unknown
}

const contexts = new WeakMap<Context, ContextState>()

export function bindContextState(ctx: Context, state: ContextState): void {
	if (contexts.has(ctx)) throw new TypeError('[core] Context is already initialized')
	contexts.set(ctx, state)
}

export function contextState(ctx: Context): ContextState {
	const state = contexts.get(ctx)
	if (!state) throw new TypeError('[core] Invalid Core Context')
	return state
}
