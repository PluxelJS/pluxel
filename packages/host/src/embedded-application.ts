import { startHostApplication } from './application-start'
import type {
	ApplicationEnvironment,
	HostStartInputs,
	PortableApplicationFactory,
} from './application'
import type { HostRuntime } from '@pluxel/core'
import { __readApplicationPrebuild } from '@pluxel/core/internal'
import { assertDataObject } from './config-records'
import { createResolvedHost, type PluginHost } from './host'
import { captureEnv } from './input-refs'
import { resolveApplicationBindings } from './input-bindings'
import {
	assertApplicationShape,
	snapshotHostDeclarations,
	type SnapshotCoreFacilities,
} from './node-declarations'

type Env = Readonly<Record<string, string | undefined>>
const EMBEDDED_RUNTIME: HostRuntime = Object.freeze({ target: 'embedded', catalog: 'fixed' })
const CLOUDFLARE_RUNTIME: HostRuntime = Object.freeze({ target: 'cloudflare', catalog: 'fixed' })

export async function startApplicationRoot(
	application: PortableApplicationFactory,
	facilities: SnapshotCoreFacilities,
	env: Env,
	hasPlatformDeadline?: () => boolean,
	target: 'embedded' | 'cloudflare' = 'embedded',
): Promise<PluginHost> {
	const startup: ApplicationEnvironment = Object.freeze({
		env: env as ApplicationEnvironment['env'],
	})
	const declaration = await application(startup)
	assertApplicationShape(declaration, 'direct')
	const { options, bindings } = snapshotHostDeclarations(declaration)
	const { prepare, acceptStartup, launch } = declaration
	const rawPrebuild = __readApplicationPrebuild(application)
	const resolved = await resolveApplicationBindings(
		{
			...options,
			runtime: target === 'cloudflare' ? CLOUDFLARE_RUNTIME : EMBEDDED_RUNTIME,
			...(rawPrebuild ? { rawPrebuild } : {}),
			coreConfig: facilities(declaration.coreConfig),
		},
		bindings,
		env,
	)
	const host = await createResolvedHost(resolved, undefined, hasPlatformDeadline)
	await startHostApplication({ prepare, acceptStartup, launch, startup }, host)
	return host
}

export async function startEmbeddedApplication(
	application: PortableApplicationFactory,
	facilities: SnapshotCoreFacilities,
	input: HostStartInputs = {},
): Promise<PluginHost> {
	if (typeof application !== 'function') throw new TypeError('[host] Application must be a factory')
	assertDataObject(input, 'startEmbeddedHost inputs', ['env'])
	return startApplicationRoot(application, facilities, captureEnv(input.env), undefined, 'embedded')
}
