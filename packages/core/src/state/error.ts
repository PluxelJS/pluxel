import type { StateIdentity } from './types'

export class StateError extends Error {
	constructor(
		readonly code:
			| 'INVALID_VALUE'
			| 'DURABILITY_UNAVAILABLE'
			| 'NOT_OPEN'
			| 'SNAPSHOT_INVALID'
			| 'BUDGET_EXCEEDED'
			| 'RESTORE_FAILED'
			| 'SAVE_FAILED'
			| 'WRITER_BLOCKED'
			| 'CLOSED',
		message: string,
		readonly identity: StateIdentity,
		options?: ErrorOptions,
	) {
		super(`[core.state] ${message}`, options)
		this.name = 'StateError'
	}
}
