import type { Context as PluxelContext } from '@pluxel/core'
import { isPluginGenerationContext } from '@pluxel/core/internal'
import { pinOwnerContext } from '../../../internal'
import type { ManagementAccessAuthorityService } from './ManagementAccessAuthorityService'
import type { ManagementAccessProvider, ManagementAccessRegistration } from './types'

/** Owner-bound registration surface for the host Management authentication provider. */
export class ManagementAccessService {
	constructor(
		private readonly ctx: PluxelContext,
		private readonly managementAccess: ManagementAccessAuthorityService,
	) {
		pinOwnerContext(this, ctx)
	}

	provide(provider: ManagementAccessProvider): ManagementAccessRegistration {
		if (!isPluginGenerationContext(this.ctx)) {
			throw new TypeError(
				'[pluxel/runtime] Management access providers must be registered by a Plugin generation.',
			)
		}
		return this.managementAccess.provideFor(this.ctx, provider)
	}
}
