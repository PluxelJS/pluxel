import { startHostApplication } from './application-start'
import type { ApplicationEnvironment, HostStartInputs, PortableApplication } from './application'
import { assertDataObject } from './config-records'
import { createResolvedHost, type PluginHost } from './host'
import { captureEnv } from './input-refs'
import { resolveApplicationBindings } from './input-bindings'
import {
	assertApplicationShape,
	snapshotHostDeclarations,
	type SnapshotCoreFacilities,
} from './node-declarations'

type Env = ApplicationEnvironment['env']
export async function startApplicationRoot(
	application: PortableApplication,
	facilities: SnapshotCoreFacilities,
	env: Env,
	hasPlatformDeadline?: () => boolean,
): Promise<PluginHost> {
	const startup = Object.freeze({ env })
	const declaration = await application(startup)
	assertApplicationShape(declaration, 'direct')
	const { options, bindings } = snapshotHostDeclarations(declaration)
	const { prepare, acceptStartup, launch } = declaration
	const resolved = await resolveApplicationBindings(
		{
			...options,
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
	application: PortableApplication,
	facilities: SnapshotCoreFacilities,
	input: HostStartInputs = {},
): Promise<PluginHost> {
	if (typeof application !== 'function') throw new TypeError('[host] Application must be a factory')
	assertDataObject(input, 'startEmbeddedHost inputs', ['env'])
	return startApplicationRoot(application, facilities, captureEnv(input.env))
}
