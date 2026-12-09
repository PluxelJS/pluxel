import { startHostApplication } from './application-start'
import type { ApplicationEnvironment, EmbeddedApplication } from './application'
import { assertDataObject } from './config-records'
import { createResolvedHost } from './host'
import { captureEnv } from './input-refs'
import { resolveApplicationBindings, type ReadInputFile } from './input-bindings'
import {
	assertApplicationShape,
	snapshotHostDeclarations,
	type HostOptions,
	type SnapshotCoreFacilities,
} from './node-declarations'

type Env = ApplicationEnvironment['env']
type Application = EmbeddedApplication<HostOptions['coreConfig'], boolean>

export type HostInputs = Readonly<{
	env?: Env
}>

export { captureEnv }

export async function startApplicationRoot(
	application: Application,
	facilities: SnapshotCoreFacilities,
	env: Env,
	readFile?: ReadInputFile,
) {
	const startup = Object.freeze({ env })
	const declaration = await application(startup)
	assertApplicationShape(declaration, 'embedded')
	const { options, bindings } = snapshotHostDeclarations(declaration)
	const { prepare, acceptStartup, launch } = declaration
	const resolved = await resolveApplicationBindings(
		{
			...options,
			coreConfig: facilities(declaration.coreConfig),
		},
		bindings,
		env,
		readFile,
	)
	const host = await createResolvedHost(resolved)
	await startHostApplication({ prepare, acceptStartup, launch, startup }, host)
	return host
}

export async function startEmbeddedApplication(
	application: Application,
	facilities: SnapshotCoreFacilities,
	input: HostInputs = {},
	readFile?: ReadInputFile,
) {
	if (typeof application !== 'function') throw new TypeError('[host] Application must be a factory')
	assertDataObject(input, 'startHost inputs', ['env'])
	return startApplicationRoot(application, facilities, captureEnv(input.env), readFile)
}
