import type { ContextHost } from '@pluxel/context'
import { snapshotZenFsCoreFacilitiesConfig } from '../internal/zenfs'
import type { Context, CoreFacilitiesConfig, CoreHostConfig, RootContext } from './Context'
import { assertCoreConfigObject } from './core-config-object'
import type { PreparedCoreFacilities } from './core-facilities'
import { createCoreContextHostWithFacilities, type CoreContextPlanConfig } from './core-plan'

export function snapshotCoreFacilitiesConfig(
	input: CoreFacilitiesConfig = {},
): PreparedCoreFacilities {
	return snapshotZenFsCoreFacilitiesConfig(input)
}

export type CoreContextHostConfig = CoreHostConfig & CoreContextPlanConfig

/** Prepare a direct Core plan with its original per-root ZenFS defaults. */
export function createCoreContextHost(
	config: CoreContextHostConfig = {},
	preparedFacilities?: PreparedCoreFacilities,
): ContextHost<Context, RootContext> {
	assertCoreConfigObject(config, '[core] Host configuration')
	const {
		name,
		runtime,
		prebuild,
		rawPrebuild,
		execution,
		executionBinding,
		createConfigService,
		createLifecycleHooks,
		services,
		...facilities
	} = config
	if (preparedFacilities !== undefined && Object.keys(facilities).length > 0)
		throw new TypeError('[core] Core facilities must be supplied once')
	return createCoreContextHostWithFacilities(
		{
			name,
			runtime,
			prebuild,
			rawPrebuild,
			execution,
			executionBinding,
			createConfigService,
			createLifecycleHooks,
			services,
		},
		preparedFacilities === undefined
			? snapshotCoreFacilitiesConfig(facilities)
			: preparedFacilities,
	)
}

export function createCoreRootContext(config: CoreHostConfig = {}): RootContext {
	return createCoreContextHost(config).createRoot()
}
