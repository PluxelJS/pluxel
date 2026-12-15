export type ScaffoldErrorCode =
	| 'template_not_found'
	| 'template_contract_invalid'
	| 'template_schema_unsupported'
	| 'template_render_invalid'
	| 'template_output_conflict'
	| 'target_conflict'
	| 'install_failed'

export class ScaffoldError extends Error {
	override readonly name = 'ScaffoldError'
	readonly code: ScaffoldErrorCode

	constructor(code: ScaffoldErrorCode, message: string, options?: ErrorOptions) {
		super(`[${code}] ${message}`, options)
		this.code = code
	}
}

export function scaffoldError(
	code: ScaffoldErrorCode,
	message: string,
	cause?: unknown,
): ScaffoldError {
	return new ScaffoldError(code, message, cause === undefined ? undefined : { cause })
}
