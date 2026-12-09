import type { StateOptions } from './types'

/** Resolve the fixed Core policy before any root resource can be acquired. */
export function resolveStateOptions(options: StateOptions = {}): Required<StateOptions> {
	if (!options || typeof options !== 'object' || Array.isArray(options))
		throw new TypeError('[core.state] options must be an object')
	for (const key of Object.keys(options))
		if (key !== 'maxSnapshotBytes') throw new TypeError(`[core.state] Unknown option: ${key}`)
	const { maxSnapshotBytes = 8 * 1024 * 1024 } = options
	if (!Number.isSafeInteger(maxSnapshotBytes) || maxSnapshotBytes <= 0)
		throw new TypeError('[core.state] maxSnapshotBytes must be a positive safe integer')
	return Object.freeze({ maxSnapshotBytes })
}
