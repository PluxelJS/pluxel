import type { RootContext } from '@pluxel/core'
import { defineHostService, type HostService } from '@pluxel/host'
import { ElysiaRuntime } from '../elysia/runtime'
import { ManagementAccessAuthority } from './access'
import { Management } from './token'
import type { ManagementEndpointOptions } from './endpoint'
import { attachManagementHttp } from './http-internal'

/** Optional Workbench bindings are borrowed from the selected Host's service. */
export type ManagementHttpOptions = Readonly<{
	/** Enable trusted uploaded scripts. Grants authenticated administrators in-process Node execution. @default false */
	scripts?: boolean
	bindings?(ctx: RootContext): Pick<ManagementEndpointOptions, 'createWorkbench' | 'artifacts'>
	onError?(error: unknown): void
}>

/** Attach shared management to the selected HTTP carrier without owning its listener. */
export function managementHttp(options: ManagementHttpOptions = {}): HostService<readonly []> {
	return defineHostService({
		name: 'ManagementHTTP',
		provides: [],
		requires: {
			http: ElysiaRuntime,
			management: Management,
			authentication: ManagementAccessAuthority,
		},
		prepare: ({ ctx, effects }) => attachManagementHttp(ctx, effects, options),
	})
}
