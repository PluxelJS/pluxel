/** Physical UTF-8 ceiling enforced in both directions by the Runtime control WebSocket. */
export const RUNTIME_SESSION_MAX_MESSAGE_BYTES: number = 256 * 1024
/** Enabled script uploads carry code, source map and input in one Cap'n Web message. */
export const RUNTIME_SCRIPT_MAX_MESSAGE_BYTES: number = 8 * 1024 * 1024

/**
 * Budget for one application DTO before Cap'n Web adds its result envelope.
 *
 * The estimate uses JSON UTF-8 bytes while Cap'n Web owns the final wire encoding, so only half of
 * the physical frame is assigned to the DTO. Keeping both values here makes that safety margin an
 * explicit carrier invariant rather than an unrelated logging magic number.
 */
export const RUNTIME_SESSION_RPC_PAYLOAD_BUDGET_BYTES: number =
	RUNTIME_SESSION_MAX_MESSAGE_BYTES / 2
