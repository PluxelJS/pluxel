import {
	hostVite,
	hostViteSingletons,
	type HostViteAttachment,
	type HostViteBatch,
	type HostViteCandidate,
	type HostViteCatalog,
	type HostViteChange,
	type HostViteOptions,
	type HostVitePluginApi,
	type HostViteProfile,
	type HostViteSingletonsOptions,
} from '../src/index'
import {
	closeHostViteSession,
	HOST_VITE_ENVIRONMENT,
	installPluxelViteUrlPrinter,
	registerHostSingleton,
	type HostViteContentCompilation,
	type HostViteProducerCompilation,
	type HostViteSemantics,
	type HostViteTranslationProject,
	type PluxelViteUrlPrinterOptions,
} from '../src/internal'
import { closeOnHotReload } from '../src/hmr'
import {
	runViteApplication,
	type RunViteApplicationOptions,
	type ViteApplicationSession,
} from '../src/run'

// controls?: 'on-demand' | 'eager'
const validOnDemand: HostViteOptions = { entry: 'app.ts', controls: 'on-demand' }
const validEager: HostViteOptions = { entry: 'app.ts', controls: 'eager' }
const invalidBoolTrue: HostViteOptions = {
	entry: 'app.ts',
	// @ts-expect-error boolean controls was replaced by 'on-demand' | 'eager'
	controls: true,
}
const invalidBoolFalse: HostViteOptions = {
	entry: 'app.ts',
	// @ts-expect-error boolean controls was replaced by 'on-demand' | 'eager'
	controls: false,
}

// hostViteSingletons({ sharedPackages })
const validSingletons: HostViteSingletonsOptions = { sharedPackages: ['@acme/services'] }
const invalidSingletons: HostViteSingletonsOptions = {
	// @ts-expect-error packages was renamed to sharedPackages
	packages: ['@acme/services'],
}

// Verify internal symbols are no longer exported from root index
import type * as RootExports from '../src/index'
// @ts-expect-error closeHostViteSession moved to @pluxel/host-vite/internal
type NoRootCloseSession = (typeof RootExports)['closeHostViteSession']
// @ts-expect-error HostViteSemantics moved to @pluxel/host-vite/internal
type NoRootSemantics = RootExports.HostViteSemantics

export type PublicExportsCheck = [
	HostViteAttachment,
	HostViteBatch,
	HostViteCandidate,
	HostViteCatalog,
	HostViteChange,
	HostViteOptions,
	HostVitePluginApi,
	HostViteProfile,
	HostViteSingletonsOptions,
	HostViteContentCompilation,
	HostViteProducerCompilation,
	HostViteSemantics,
	HostViteTranslationProject,
	PluxelViteUrlPrinterOptions,
	RunViteApplicationOptions,
	ViteApplicationSession,
	NoRootCloseSession,
	NoRootSemantics,
]

void [
	hostVite,
	hostViteSingletons,
	closeHostViteSession,
	HOST_VITE_ENVIRONMENT,
	installPluxelViteUrlPrinter,
	registerHostSingleton,
	closeOnHotReload,
	runViteApplication,
	validOnDemand,
	validEager,
	invalidBoolTrue,
	invalidBoolFalse,
	validSingletons,
	invalidSingletons,
]
