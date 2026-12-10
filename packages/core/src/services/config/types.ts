export type ConfigIssuePath = Array<string | number>

export interface ConfigIssue {
	message: string
	path: ConfigIssuePath
}

export type ConfigValidationErrors = Record<string, Record<string, ConfigIssue[]>>

export class ConfigValidationError extends Error {
	override readonly name = 'ConfigValidationError'
	readonly code = 'config_validation_failed'
	constructor(
		message: string,
		public readonly errors: ConfigValidationErrors,
	) {
		super(message)
	}
}

export type StandardSchemaParseResult =
	| { success: true; output: unknown }
	| { success: false; issues: ConfigIssue[] }
