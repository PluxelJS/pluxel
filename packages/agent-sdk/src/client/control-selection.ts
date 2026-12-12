import {
	parsePluginDefinitionAddress,
	parsePluginEntryAddress,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import { ScriptExecutionError } from '@pluxel/host/internal/agent/protocol'

/** Omit both fields to synchronize all committed definitions. */
export type ControlSyncSelection = Readonly<
	| {
			/** Exact npm package name, including definitions from its subpaths. */
			packageName?: string
			definition?: never
	  }
	| {
			packageName?: never
			/** One exact standard definition address, including source-entry definitions. */
			definition?: PluginDefinitionAddress
	  }
>

/** Validate and fix the optional selection before opening a target or downloading material. */
export function parseControlSyncSelection(
	input: Readonly<{ packageName?: unknown; definition?: unknown }>,
): ControlSyncSelection {
	const { packageName, definition } = input
	if (packageName !== undefined && definition !== undefined)
		throw new ScriptExecutionError(
			'invalid_input',
			'Choose packageName or definition for control synchronization',
		)
	try {
		if (definition !== undefined)
			return Object.freeze({ definition: parsePluginDefinitionAddress(definition) })
		if (packageName !== undefined) {
			if (typeof packageName !== 'string') throw new TypeError('packageName must be a string')
			parsePluginEntryAddress({ kind: 'package-root', packageName })
			return Object.freeze({ packageName })
		}
		return Object.freeze({})
	} catch (error) {
		throw new ScriptExecutionError(
			'invalid_input',
			error instanceof Error ? error.message : 'Invalid control synchronization selection',
		)
	}
}
