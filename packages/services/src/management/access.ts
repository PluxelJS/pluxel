import { resolveContextService } from '@pluxel/core/internal'
import type { RootContext, Context } from '@pluxel/core'
import { installOwnerViewService, installRootService } from '@pluxel/core/host'
import { defineHostService, type HostService } from '@pluxel/host'
import { ManagementAccessAuthorityService } from './services/management-access/ManagementAccessAuthorityService'
import { ManagementAccessService } from './services/management-access/ManagementAccessService'
export abstract class ManagementAccess {}
export interface ManagementAccess extends ManagementAccessService {}
export abstract class ManagementAccessAuthority {
	static readonly access = 'root' as const
}
export interface ManagementAccessAuthority extends ManagementAccessAuthorityService {}
export type * from './services/management-access/types'
export type {
	ManagementAuthenticationSession,
	ManagementAccessAdmission,
} from './services/management-access/ManagementAccessAuthorityService'

/** Installs authentication authority and owner-bound provider registration, without opening an endpoint. */
export function managementAccess(): HostService {
	return defineHostService({
		name: 'ManagementAccess',
		provides: [
			installRootService(ManagementAccessAuthority, {
				create: (ctx) => new ManagementAccessAuthorityService(ctx as RootContext),
			}),
			installOwnerViewService(ManagementAccess, {
				createRoot: (ctx) =>
					new ManagementAccessService(
						ctx as RootContext,
						resolveContextService(ctx, ManagementAccessAuthority),
					),
				createView: (root, owner) =>
					new ManagementAccessService(
						owner as Context,
						resolveContextService(root.ctx.root, ManagementAccessAuthority),
					),
			}),
		],
	})
}
