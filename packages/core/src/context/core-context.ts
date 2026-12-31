import type { Context, RootContext } from './Context'
import { contextState as stateOf, bindContextState } from './context-state'
import { LoggerService } from '../logging/LoggerService'
import { EffectsService } from '../services/effects/EffectsService'
import { EventsServiceView, type createEventsBackend } from '../services/events/EventsService'
import type { ConfigService } from '../services/config/ConfigService'
import type { PluginService } from '../plugins/runtime/PluginService'
import type { FsService } from '../fs/service'
import type { StateRuntime } from '../state/service'
import type { VaultRuntime } from '../vault/runtime'
import type { RuntimeLogging } from '../logging/logging'
import { pluginNodePhysicalKey } from '../internal/plugin-address'
import type { OutboundHttpRuntime } from '../http/runtime'
import type { CoreStorage } from '../storage/documents'
import type { HostRuntime } from '../plugin-targets'
import type { PrebuildReader } from '../internal/prebuild'
import { ownerLifetimeSignal } from '../internal/owner-invocations'
import { withErrno } from 'kerium/error'

/** Fixed Core facilities. They never participate in the application's service registry. */
export interface CoreRuntime {
	readonly hostRuntime: HostRuntime
	readonly prebuild: PrebuildReader
	readonly config: ConfigService
	readonly plugins: PluginService
	readonly storage: CoreStorage
	readonly state: StateRuntime
	readonly vault: VaultRuntime
	readonly http: OutboundHttpRuntime
	readonly getEventsBackend: () => ReturnType<typeof createEventsBackend>
	readonly logging: RuntimeLogging | undefined
}

const runtimes = new WeakMap<RootContext, CoreRuntime>()

export function requireCoreRuntime(ctx: Context): CoreRuntime {
	const runtime = runtimes.get(ctx.root)
	if (!runtime) throw new TypeError('[core] Context does not belong to a Core host')
	return runtime
}

export function requireCoreFilesystem(ctx: Context): FsService {
	const files = requireCoreRuntime(ctx).storage.files
	if (!files) throw withErrno('ENOTSUP', 'This Host does not provide a plugin filesystem')
	return files
}

const properties: PropertyDescriptorMap = {
	logger: {
		get(this: Context) {
			const state = stateOf(this)
			return (state.logger ??= state.owner === this ? new LoggerService(this) : state.owner.logger)
		},
	},
	effects: {
		get(this: Context) {
			const state = stateOf(this)
			return (state.effects ??=
				state.owner === this ? new EffectsService(this) : state.owner.effects)
		},
	},
	events: {
		get(this: Context) {
			const state = stateOf(this)
			return (state.events ??= new EventsServiceView(
				this,
				requireCoreRuntime(this).getEventsBackend,
			))
		},
	},
	runtime: {
		get(this: Context) {
			return requireCoreRuntime(this).hostRuntime
		},
	},
	prebuild: {
		get(this: Context) {
			return requireCoreRuntime(this).prebuild
		},
	},
}

const pluginProperties: PropertyDescriptorMap = {
	signal: {
		get(this: Context) {
			const state = stateOf(this)
			return state.signal ?? ownerLifetimeSignal(state.scope)
		},
	},
	fs: {
		get(this: Context) {
			const state = stateOf(this)
			if (state.fs) return state.fs
			const address = this.pluginInfo?.nodeAddress
			if (!address) throw new TypeError('[core.fs] A Plugin node address is required')
			const directory = `plugins/${pluginNodePhysicalKey(address)}`
			return (state.fs = async (requirement) =>
				requireCoreFilesystem(this).directory(directory, requirement))
		},
	},
	vault: {
		get(this: Context) {
			return requireCoreRuntime(this).vault.forOwner(stateOf(this).scope)
		},
	},
	state: {
		get(this: Context) {
			return requireCoreRuntime(this).state.forOwner(stateOf(this).scope)
		},
	},
	wretch: {
		get(this: Context) {
			return requireCoreRuntime(this).http.wretchFor(stateOf(this).scope)
		},
	},
	fetch: {
		get(this: Context) {
			return requireCoreRuntime(this).http.fetchFor(stateOf(this).scope)
		},
	},
}

const rootFields = Object.entries(properties)
const pluginFields = Object.entries(pluginProperties)

/** Construction-only binding of the fixed Core fields, before a Context is published. */
export function initializeCoreContext(
	ctx: Context,
	scope: Context = ctx,
	owner: Context = ctx,
	values?: Pick<Context, 'logger' | 'effects'>,
): Context {
	bindContextState(ctx, { scope, owner, ...values })
	for (const [key, descriptor] of rootFields) Object.defineProperty(ctx, key, descriptor)
	if (ctx !== ctx.root) {
		for (const [key, descriptor] of pluginFields) Object.defineProperty(ctx, key, descriptor)
	}
	return ctx
}

export function initializeCoreRootContext(root: RootContext, runtime: CoreRuntime): RootContext {
	runtimes.set(root, runtime)
	initializeCoreContext(root)
	Object.defineProperty(root, 'logging', { get: () => runtime.logging })
	return root
}

export function coreContextScope(ctx: Context): Context {
	return stateOf(ctx).scope
}
