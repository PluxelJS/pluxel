import type { RootContext } from '@pluxel/core'
import { RuntimeManagementTargetImpl } from './services/management/RuntimeManagementTarget'
import type { RuntimeManagementTarget } from './web/management-target'

export {
	createManagementEndpoint,
	type ManagementEndpoint,
	type ManagementEndpointOptions,
	type ManagementPeer,
	type ManagementConnection,
	type ManagementUpgrade,
} from './web/session/endpoint'
export type { ManagementSocket } from './web/session/elysia-websocket'

/** Host-only adapter for an authenticated endpoint; the target reuses the installed Host coordinator. */
export function createHostManagementTarget(
	ctx: RootContext,
	session?: Readonly<{ signal: AbortSignal }>,
): RuntimeManagementTarget {
	if (ctx !== ctx.root) throw new TypeError('Management target requires a Host root Context')
	return new RuntimeManagementTargetImpl(ctx, session?.signal)
}
