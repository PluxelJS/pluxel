import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { ValibotSchemaV1 } from '../../services/config/standardSchema'
import type { Context, PluginContext } from '../../context/Context'
import { requirePluginService } from '../../internal/plugin-service'
import { isPluginRef, type PluginRef } from '../runtime/definition'
import type {
	ConfigControl,
	ConfigHandle,
	ConfigUpdateListener,
	PluginOwnConfigResult,
} from '../spec'
import type { BasePlugin, PluginCleanup } from './BasePlugin'
import {
	accessPluginConfig,
	assertPluginConfigOwnership,
	registerPluginConfigUpdateListener,
	type PluginConfigOperation,
} from './ConfigUpdate'

/** Consumer-owned child Context for one attachment to a running provider. */
export interface PluginAttachmentContext extends PluginContext {
	readonly signal: AbortSignal
}

/** One-shot startup wiring window passed into `init(init: PluginInit)` on Plugins and Parts. */
export interface PluginInit {
	/** Startup cancellation signal; aborts on `startTimeoutMs` timeout or generation withdrawal (`ctx.signal`). */
	readonly signal: AbortSignal
	/** Provider availability or replacement restarts this Plugin and its required dependents. */
	optional<T extends BasePlugin>(ref: PluginRef<T>): T | undefined
	/** Run setup once per ready pair. Either endpoint withdrawing releases this attachment. */
	attachTo<T extends BasePlugin>(
		ref: PluginRef<T>,
		setup: (provider: T, ctx: PluginAttachmentContext) => PluginCleanup,
	): void
	/** Register a config hot-update listener once during this owner's `init()` window. */
	onConfigUpdate<S extends ValibotSchemaV1>(
		selection: S | ConfigHandle<S>,
		listener: ConfigUpdateListener<StandardSchemaV1.InferOutput<NoInfer<S>> & object>,
	): void
	/** Acquire a strongly-typed read/write control handle for this owner's config declaration. */
	configControl<S extends ValibotSchemaV1>(selection: S | ConfigHandle<S>): ConfigControl<S>
}

// Single authoritative init-window gate per Plugin and per Part occurrence.
const activeInitContexts = new WeakSet<Context>()

/** @internal Whether the given Plugin or Part owner Context is currently inside its `init()` window. */
export function isPluginInitializing(owner: Context): boolean {
	return activeInitContexts.has(owner)
}

function createConfigControl(owner: Context, selection: object): ConfigControl<any> {
	const mutate = (
		operation: PluginConfigOperation,
		revision: string | undefined,
	): Promise<PluginOwnConfigResult<any>> => {
		if (typeof revision !== 'string' || !revision) {
			return Promise.resolve({
				ok: false,
				code: 'invalid_input',
				message: 'Config writes require an expectedManagedRevision.',
			})
		}
		return accessPluginConfig(owner, selection, operation, revision) as Promise<
			PluginOwnConfigResult<any>
		>
	}

	return Object.freeze({
		get: () => accessPluginConfig(owner, selection, { kind: 'get' }),
		patch: (change: any, options: { readonly expectedManagedRevision: string }) =>
			mutate({ kind: 'patch', change }, options?.expectedManagedRevision),
		reset: (options: {
			readonly expectedManagedRevision: string
			readonly paths?: readonly (readonly string[])[]
		}) => mutate({ kind: 'reset', paths: options?.paths }, options?.expectedManagedRevision),
	}) as ConfigControl<any>
}

/** @internal Open a single-use `init()` window for one Plugin or Part owner Context. */
export function openPluginInitWindow(
	owner: Context,
	signal: AbortSignal,
	partPath: readonly string[] = [],
): Readonly<{ init: PluginInit; close(): void }> {
	let active = true
	let cachedControl: unknown
	activeInitContexts.add(owner)

	const assertActive = (action: string): void => {
		if (!active) {
			throw new Error(`[pluxel/core] ${action} is only available during the owner init()`)
		}
	}

	const assertRef = <T extends BasePlugin>(ref: PluginRef<T>, action: string): void => {
		assertActive(action)
		if (!isPluginRef(ref)) {
			throw new TypeError('[pluxel/core] Expected a lowered module-level PluginRef')
		}
	}

	const init = Object.freeze({
		signal,
		optional<T extends BasePlugin>(ref: PluginRef<T>): T | undefined {
			assertRef(ref, 'init.optional()')
			return requirePluginService(owner).resolvePluginRef(ref, owner)
		},
		attachTo<T extends BasePlugin>(
			ref: PluginRef<T>,
			setup: (provider: T, ctx: PluginAttachmentContext) => PluginCleanup,
			site?: number,
		): void {
			assertRef(ref, 'init.attachTo()')
			if (
				typeof setup !== 'function' ||
				site === undefined ||
				!Number.isSafeInteger(site) ||
				site < 0
			) {
				throw new TypeError(
					'[pluxel/core] init.attachTo() requires a lowered declaration in init()',
				)
			}
			requirePluginService(owner).registerAttachment(owner, partPath, ref, site, setup)
		},
		onConfigUpdate<S extends ValibotSchemaV1>(
			selection: S | ConfigHandle<S>,
			listener: ConfigUpdateListener<StandardSchemaV1.InferOutput<NoInfer<S>> & object>,
		): void {
			assertActive('init.onConfigUpdate()')
			registerPluginConfigUpdateListener(owner, selection as Readonly<object>, listener as never)
		},
		configControl<S extends ValibotSchemaV1>(selection: S | ConfigHandle<S>): ConfigControl<S> {
			assertActive('init.configControl()')
			assertPluginConfigOwnership(owner, selection, 'init.configControl()')
			cachedControl ??= createConfigControl(owner, selection)
			return cachedControl as ConfigControl<S>
		},
	}) as PluginInit

	return Object.freeze({
		init,
		close() {
			active = false
			activeInitContexts.delete(owner)
		},
	})
}
