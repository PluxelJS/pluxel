import type { StateIdentity } from './types'

export type StateErrorCode =
	| 'invalid_value'
	| 'durability_unavailable'
	| 'not_open'
	| 'snapshot_invalid'
	| 'budget_exceeded'
	| 'restore_failed'
	| 'save_failed'
	| 'writer_blocked'
	| 'closed'

export class StateError extends Error {
	override readonly name = 'StateError'
	constructor(
		readonly code: StateErrorCode,
		message: string,
		readonly identity?: StateIdentity,
		options?: ErrorOptions,
	) {
		super(`[core.state] ${message}`, options)
	}
}
