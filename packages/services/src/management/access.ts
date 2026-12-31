import { resolveContextService } from '@pluxel/core/internal'
import { SERVICE_ACCESS, type RootContext, type Context } from '@pluxel/core'
import { installScopeService, installRootService } from '@pluxel/core/host'
import { defineHostService, type HostService } from '@pluxel/host'
import { ManagementAccessAuthorityService } from './services/management-access/ManagementAccessAuthorityService'
import { ManagementAccessService } from './services/management-access/ManagementAccessService'
export abstract class ManagementAccess {
	static readonly access = 'owner' as const
}
export interface ManagementAccess extends Pick<ManagementAccessService, 'provide'> {
	readonly [SERVICE_ACCESS]?: 'owner'
}
export abstract class ManagementAccessAuthority {
	static readonly access = 'root' as const
}
export interface ManagementAccessAuthority extends ManagementAccessAuthorityService {
	readonly [SERVICE_ACCESS]?: 'root'
}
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
			installScopeService(ManagementAccess, {
				create: (owner) => {
					const service = new ManagementAccessService(
						owner as Context,
						resolveContextService(owner.root, ManagementAccessAuthority),
					)
					const view: ManagementAccess = {
						provide: (provider) => service.provide(provider),
					}
					return Object.freeze(view)
				},
			}),
		],
	})
}
