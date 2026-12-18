export const LOG_METHODS: ReadonlySet<string> = new Set([
	'trace',
	'debug',
	'info',
	'warn',
	'error',
	'fatal',
])
export const ERROR_LOG_METHODS: ReadonlySet<string> = new Set(['warn', 'error', 'fatal'])
export const CANONICAL_ERROR_KEYS: ReadonlySet<string> = new Set(['error', 'err'])
export const ERROR_LIKE_IDENTIFIERS: ReadonlySet<string> = new Set(['error', 'err', 'e'])

export const ALLOWED_TOP_LEVEL_CLASS_WRAPPERS: ReadonlySet<string> = new Set([
	'Program',
	'ExportDefaultDeclaration',
	'ExportNamedDeclaration',
	'VariableDeclaration',
	'VariableDeclarator',
	'ExpressionStatement',
	'AssignmentExpression',
	'ParenthesizedExpression',
	'SequenceExpression',
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSTypeAssertion',
])

export const ALLOWED_GET_LOGGER_PATHS: readonly string[] = [
	'/packages/core/src/logger/',
	'/packages/core/src/logging/',
	'/packages/core/tests/logging/',
]
