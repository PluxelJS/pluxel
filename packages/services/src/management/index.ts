import { installRootService } from '@pluxel/core/host'
import { defineHostService, type HostService } from '@pluxel/host'
import { markControlConsumerService } from '@pluxel/host/internal'
import { ManagementAccessAuthority } from './access'
import { Management, CatalogLayout } from './token'
import { RuntimeManagementService } from './services/RuntimeManagementService'
import { PluginCatalogLayoutService } from './services/management/PluginCatalogLayoutService'
import { bindManagementHostOptions, type ManagementHostOptions } from './host-options'
import { readProductDescriptor, type HostApplicationMeta } from './product-contract'

export { Management, CatalogLayout } from './token'
export type ManagementOptions = ManagementHostOptions &
	Readonly<{
		application?: HostApplicationMeta
		workbench?: boolean
	}>

/** Installs the shared Host management projection. Authentication and persistence are explicit prerequisites. */
export function management(options: ManagementOptions = {}): HostService {
	const application = Object.freeze({
		product: options.application?.product
			? readProductDescriptor(options.application.product, 'management.application.product')
			: null,
	})
	const workbench = options.workbench === true
	const inputs = Object.freeze({ recentUpdate: options.recentUpdate })
	return markControlConsumerService(
		defineHostService({
			name: 'Management',
			requires: { authentication: ManagementAccessAuthority },
			provides: [
				installRootService(Management, {
					create: (ctx) => new RuntimeManagementService(ctx, application, workbench),
				}),
				installRootService(CatalogLayout, {
					create: (ctx) => new PluginCatalogLayoutService(ctx),
				}),
			],
			prepare: ({ ctx, effects }) => {
				effects.defer(bindManagementHostOptions(ctx, inputs), {
					tag: 'ManagementInputs',
					phase: 'shutdown',
				})
			},
		}),
	)
}
