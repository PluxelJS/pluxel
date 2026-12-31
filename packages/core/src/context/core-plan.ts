import {
	createCorePluginExecutionBinding,
	assertCorePluginExecutionBinding,
	type CoreExecutionConfig,
	type CorePluginExecutionBinding,
} from './plugin-execution'
import { ConfigService } from '../services/config/ConfigService'
import { createEventsBackend } from '../services/events/EventsService'
import { createCoreLoggingRuntime } from './core-logging'
import { assertPreparedCoreFacilities, type PreparedCoreFacilities } from './core-facilities'
import { assertCoreConfigObject } from './core-config-object'
import { PluginService } from '../plugins/runtime/PluginService'
import { VaultRuntime } from '../vault/runtime'
import { StateRuntime } from '../state/service'
import { createOutboundHttpRuntime } from '../http/runtime'
import {
	freezeCorePluginLifecycleHooks,
	type CorePluginLifecycleHooks,
} from '../plugins/runtime/plugin-service/HostLifecycle'
import { type ContextHost, type ServiceInstallation } from '@pluxel/context'
import { createContextPlan, createRootContext } from '@pluxel/context/internal'
import { type Context, type RootContext } from './Context'
import { initializeCoreRootContext, requireCoreFilesystem, type CoreRuntime } from './core-context'
import { createGenerationContext, createOwnerContext } from './context-factory'
import { DEFAULT_HOST_RUNTIME, parseHostRuntime, type HostRuntime } from '../plugin-targets'
import {
	createPrebuildReader,
	snapshotPrebuildEntries,
	snapshotRawPrebuildRecord,
	type PrebuildEntry,
	type PrebuildRawSource,
	type PrebuildReader,
} from '../internal/prebuild'

/** Cache one fixed facility without moving it into the extension service registry. */
function lazy<T>(name: string, factory: () => T): () => T {
	let value: T
	let ready = false
	let constructing = false
	let create: undefined | (() => T) = factory
	return () => {
		if (ready) return value
		if (constructing) throw new Error(`[core] Construction cycle at ${name}`)
		constructing = true
		try {
			value = create!()
			if (value === undefined) throw new TypeError(`[core] ${name} returned undefined`)
			ready = true
			create = undefined
			return value
		} finally {
			constructing = false
		}
	}
}

export type CoreContextPlanConfig = Readonly<{
	name?: string
	runtime?: HostRuntime
	prebuild?: readonly PrebuildEntry[]
	/** @internal Compiler-emitted raw prebuild map merged beneath explicit prebuild entries. */
	rawPrebuild?: PrebuildRawSource
	execution?: CoreExecutionConfig
	/** One-time Host preparation seam, fixed before Plugin admission. */
	executionBinding?: CorePluginExecutionBinding
	createConfigService?: (root: RootContext) => ConfigService
	createLifecycleHooks?: (root: RootContext) => CorePluginLifecycleHooks
	services?: readonly ServiceInstallation[]
}>

const planFields = new Set([
	'name',
	'runtime',
	'prebuild',
	'rawPrebuild',
	'execution',
	'executionBinding',
	'createConfigService',
	'createLifecycleHooks',
	'services',
])

function createCoreRuntime(
	root: RootContext,
	{
		createStorage,
		state: stateConfig,
		vault: vaultConfig,
		http: httpConfig,
		events: eventsConfig,
		logtape,
	}: PreparedCoreFacilities,
	config: Pick<CoreContextPlanConfig, 'createConfigService' | 'createLifecycleHooks'>,
	execution: CorePluginExecutionBinding,
	hostRuntime: HostRuntime,
	createRootPrebuild: () => PrebuildReader,
): CoreRuntime {
	const prebuild = createRootPrebuild()
	const storage = lazy('storage', () => createStorage(root))
	const published = new WeakSet<Context>()
	let stateRuntime: StateRuntime | undefined
	const state = lazy('State', () => {
		stateRuntime = new StateRuntime(root, storage(), stateConfig.maxSnapshotBytes, published)
		return stateRuntime
	})
	const vault = lazy(
		'Vault',
		() => new VaultRuntime(root, vaultConfig, () => requireCoreFilesystem(root)),
	)
	const http = lazy('outbound HTTP', () => createOutboundHttpRuntime(root, httpConfig))
	const getEventsBackend = lazy('events', () => createEventsBackend(root, eventsConfig))
	const configService = lazy('configuration', () =>
		config.createConfigService ? config.createConfigService(root) : new ConfigService(root),
	)
	const logging = logtape
		? lazy('logging', () => createCoreLoggingRuntime(root, logtape))
		: undefined
	const plugins = lazy('Plugin runtime', () => {
		const executionConfig = execution.read()
		const hooks = freezeCorePluginLifecycleHooks(config.createLifecycleHooks?.(root))
		return new PluginService(root, executionConfig, {
			...hooks,
			prepareCommit(publication) {
				stateRuntime?.preparePublication(publication.started)
				return hooks.prepareCommit?.(publication)
			},
			publishCommit(publication) {
				// A generation may first access its Store long after publication.
				for (const ctx of publication.started) {
					published.add(ctx)
					stateRuntime?.publish(ctx)
				}
				return hooks.publishCommit?.(publication)
			},
		})
	})
	return {
		hostRuntime,
		prebuild,
		get storage() {
			return storage()
		},
		get state() {
			return state()
		},
		get vault() {
			return vault()
		},
		get http() {
			return http()
		},
		getEventsBackend,
		get config() {
			return configService()
		},
		get plugins() {
			return plugins()
		},
		get logging() {
			return logging?.()
		},
	}
}

/** Compile application services alongside the already selected Core facilities. */
export function createCoreContextHostWithFacilities(
	config: CoreContextPlanConfig,
	inputs: PreparedCoreFacilities,
): ContextHost<Context, RootContext> {
	assertCoreConfigObject(config, '[core] Host plan', planFields)
	assertPreparedCoreFacilities(inputs)
	for (const key of ['createConfigService', 'createLifecycleHooks'] as const) {
		if (config[key] !== undefined && typeof config[key] !== 'function')
			throw new TypeError(`[core] ${key} must be a function`)
	}
	const {
		name = 'root',
		runtime: configuredRuntime,
		prebuild: configuredPrebuild,
		rawPrebuild: configuredRawPrebuild,
		execution: configuredExecution,
		executionBinding,
		createConfigService,
		createLifecycleHooks,
		services,
	} = config
	if (typeof name !== 'string' || !name.trim())
		throw new TypeError('[core] name must be a non-empty string')
	if (executionBinding !== undefined && configuredExecution !== undefined)
		throw new TypeError('[core] executionBinding and execution cannot be supplied together')
	const hostRuntime =
		configuredRuntime === undefined
			? DEFAULT_HOST_RUNTIME
			: parseHostRuntime(configuredRuntime, '[core] runtime')
	const validatedEntries = snapshotPrebuildEntries(configuredPrebuild, '[core] prebuild')
	const validatedRaw = snapshotRawPrebuildRecord(configuredRawPrebuild, '[core] rawPrebuild')
	const execution =
		executionBinding === undefined ? createCorePluginExecutionBinding() : executionBinding
	assertCorePluginExecutionBinding(execution)
	if (executionBinding === undefined)
		execution.bind(configuredExecution === undefined ? {} : configuredExecution)
	const factories = Object.freeze({ createConfigService, createLifecycleHooks })
	const plan = createContextPlan(name, services ?? [])
	const roots = new WeakSet<RootContext>()
	function assertRoot(root: RootContext): void {
		if (!roots.has(root)) throw new TypeError('[core] Context belongs to a different host')
	}
	return Object.freeze({
		name,
		createRoot(rootName = name) {
			const root = createRootContext(plan, rootName) as RootContext
			initializeCoreRootContext(
				root,
				createCoreRuntime(root, inputs, factories, execution, hostRuntime, () =>
					createPrebuildReader(validatedRaw, validatedEntries),
				),
			)
			roots.add(root)
			return Object.preventExtensions(root)
		},
		createScope(root: RootContext, scopeName: string) {
			assertRoot(root)
			return Object.preventExtensions(createGenerationContext(root, scopeName))
		},
		createChild(parent: Context, childName: string) {
			assertRoot(parent.root)
			return Object.preventExtensions(createOwnerContext(parent, childName))
		},
	}) as ContextHost<Context, RootContext>
}
