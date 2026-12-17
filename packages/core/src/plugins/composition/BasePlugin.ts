import type { Context, PluginContext } from '../../context/Context'
import { closeConsumerInvocations, closeOwnerInvocations } from '../../internal/owner-invocations'
import type { PluginSourceForkTarget } from '../../internal/plugin-target-store'
import {
	EffectsDisposedError,
	invokeDisposableLike,
	isDisposableLike,
	type Cleanup,
	type DisposableLike,
} from '../../services/effects/EffectsService'
import {
	pluginDefaultNodeAddressOf,
	pluginDefinitionAddressOf,
	pluginSourceForkOf,
	type PluginConfigDefinition,
} from '../runtime/definition'
import {
	pluginDefinitionIndexKey,
	type PluginDefaultNodeAddress,
	type PluginDefinitionAddress,
} from '../runtime/identity'
import type { PluginPartDefinitionTree } from '../runtime/part-definition'
import type { ForkablePluginConstructor, PluginConstructor } from '../types'
import {
	notifyPluginConfigFields,
	type ConfigFieldBinding,
	type PluginConfigNotificationResult,
} from './ConfigUpdate'
import { openPluginInitWindow, type PluginInit } from './PluginInit'
import {
	createRootPluginParts,
	finalizePluginParts,
	getPluginPartDecoratorContext,
	startPluginParts,
	type PluginUse,
} from './PluginPart'
import { LATE_INIT_CLEANUP_ERROR } from './symbols'

type RootPluginParts = ReturnType<typeof createRootPluginParts>

type PluginGenerationState = {
	readonly ctx: PluginContext
	readonly parts: RootPluginParts
	readonly declaredRequirements: ReadonlySet<string>
	readonly resolvedByRequirement: ReadonlyMap<string, BasePlugin>
	configFields?: ConfigFieldBinding[]
}

type ConstructionFrame = {
	readonly expectedImplementation: PluginConstructor
	readonly ctx: PluginContext
	readonly parts: PluginPartDefinitionTree
	readonly declaredRequirements: ReadonlySet<string>
	readonly resolveRequirement: PluginRequirementResolver
	readonly resolvedByRequirement: ReadonlyMap<string, BasePlugin>
	readonly partContexts: Set<Context>
	consumed: boolean
}

/** @internal Resolve only providers already admitted by the owning Plugin graph. */
export type PluginRequirementResolver = (
	requirement: PluginDefinitionAddress,
	consumer: Context,
) => BasePlugin

const instanceState = new WeakMap<BasePlugin, PluginGenerationState>()
const callerSurfaceByInstance = new WeakMap<BasePlugin, readonly PropertyKey[]>()
const constructionStack: ConstructionFrame[] = []
let resolveFacadeTarget: ((facade: BasePlugin) => BasePlugin | undefined) | undefined

function captureCallerSurface(plugin: BasePlugin): readonly PropertyKey[] {
	const properties: PropertyKey[] = []
	const seen = new Set<PropertyKey>()
	let current: object | null = plugin
	while (current && current !== Object.prototype) {
		for (const property of Reflect.ownKeys(current)) {
			if (property === 'constructor' || property === '$use' || property === 'init') continue
			if (seen.has(property)) continue
			seen.add(property)
			properties.push(property)
		}
		current = Reflect.getPrototypeOf(current) as object | null
	}
	return Object.freeze(properties)
}

function releaseConstructionFrame(frame: ConstructionFrame, cause?: unknown): void {
	const popped = constructionStack.pop()
	if (popped === frame) return
	constructionStack.length = 0
	throw new Error('[pluxel/core] Plugin construction stack was corrupted', { cause })
}

export type PluginCleanup = void | Cleanup | DisposableLike

/** @internal Core-only adapter consumed by the generation lifecycle actor. */
export interface PluginLifecycleAdapter {
	init?: (signal: AbortSignal) => PluginCleanup | Promise<PluginCleanup>
	finalize?: (signal: AbortSignal) => void | Promise<void>
	drain: () => Promise<void>
	subscribeErrors?: (cb: (err: unknown) => void) => undefined | (() => void)
}

function stateOf(plugin: BasePlugin): PluginGenerationState {
	let state = instanceState.get(plugin)
	if (!state && resolveFacadeTarget) {
		const target = resolveFacadeTarget(plugin)
		if (target) state = instanceState.get(target)
	}
	if (!state) throw new TypeError('[pluxel/core] Invalid Plugin instance')
	return state
}

async function disposeLate(resource: Cleanup | DisposableLike): Promise<void> {
	if (typeof resource === 'function') await resource()
	else await invokeDisposableLike(resource)
}

function lateCleanupError(cause: unknown): Error {
	const detail = cause instanceof Error ? cause.message : String(cause)
	const error = new Error(`Late Plugin init cleanup failed: ${detail}`, { cause }) as Error & {
		[LATE_INIT_CLEANUP_ERROR]?: true
	}
	Object.defineProperty(error, LATE_INIT_CLEANUP_ERROR, { value: true })
	return error
}

async function adoptCleanup(ctx: Context, resource: PluginCleanup): Promise<void> {
	if (resource === undefined) return
	try {
		if (typeof resource === 'function') ctx.effects.defer(resource)
		else if (isDisposableLike(resource)) ctx.effects.own(resource)
		else throw new TypeError('[pluxel/core] Plugin init() returned an invalid cleanup resource')
	} catch (error) {
		if (!(error instanceof EffectsDisposedError)) throw error
		try {
			await disposeLate(resource as Cleanup | DisposableLike)
		} catch (cause) {
			throw lateCleanupError(cause)
		}
	}
}

/**
 * Plugin author base class. Construction is admitted only by Core's synchronous generation
 * construction stack; constructors, nodes and generations are deliberately different concepts.
 */
export abstract class BasePlugin {
	/** Return the pure canonical definition address for this Plugin declaration (including abstract tokens). */
	static definitionAddress(): PluginDefinitionAddress {
		return pluginDefinitionAddressOf(this)
	}

	/** Return the pure canonical default node address for this concrete Plugin; abstract tokens are rejected at compile time. */
	static nodeAddress<P extends PluginConstructor>(this: P): PluginDefaultNodeAddress {
		return pluginDefaultNodeAddressOf(this)
	}

	/** Return an immutable fork target carrying constructor evidence; requires `static readonly [PLUXEL_SPEC] = { forkable: true } as const`. */
	static fork<P extends ForkablePluginConstructor>(
		this: P,
		forkId: string,
	): PluginSourceForkTarget<P> {
		return pluginSourceForkOf(this, forkId)
	}

	constructor() {
		const frame = constructionStack.at(-1)
		if (!frame || frame.consumed || (new.target as unknown) !== frame.expectedImplementation) {
			throw new Error('[pluxel/core] Plugin instances can only be constructed by Core')
		}
		frame.consumed = true
		const state: PluginGenerationState = {
			ctx: frame.ctx,
			parts: createRootPluginParts(
				this,
				frame.ctx,
				frame.parts,
				frame.resolveRequirement,
				frame.resolvedByRequirement,
				frame.partContexts,
			),
			declaredRequirements: frame.declaredRequirements,
			resolvedByRequirement: frame.resolvedByRequirement,
		}
		instanceState.set(this, state)
	}

	get ctx(): PluginContext {
		return stateOf(this).ctx
	}

	protected get $use(): PluginUse<this> {
		const state = instanceState.get(this)
		if (!state) {
			throw new TypeError('[pluxel/core] this.$use is only available on the owning Plugin instance')
		}
		return state.parts as unknown as PluginUse<this>
	}

	protected init?(_init: PluginInit): PluginCleanup | Promise<PluginCleanup>
}

/** @internal Construct exactly one Plugin generation with the candidate implementation. */
export function constructPluginGeneration<T extends BasePlugin>(
	implementation: PluginConstructor,
	ctx: PluginContext,
	parts: PluginPartDefinitionTree,
	constructorRequires: readonly PluginDefinitionAddress[],
	resolveRequirement: PluginRequirementResolver,
	resolvedByRequirement: ReadonlyMap<string, BasePlugin>,
	partContexts: Set<Context>,
): T {
	const frame: ConstructionFrame = {
		expectedImplementation: implementation,
		ctx,
		parts,
		declaredRequirements: new Set(constructorRequires.map(pluginDefinitionIndexKey)),
		resolveRequirement,
		resolvedByRequirement,
		partContexts,
		consumed: false,
	}
	constructionStack.push(frame)
	let plugin: T
	try {
		const dependencies = constructorRequires.map((requirement) =>
			resolveRequirement(requirement, ctx),
		)
		plugin = Reflect.construct(implementation, dependencies, implementation) as T
		if (!frame.consumed || !instanceState.has(plugin)) {
			throw new TypeError('[pluxel/core] Plugin implementation must extend BasePlugin')
		}
		finalizePluginParts(stateOf(plugin).parts)
		callerSurfaceByInstance.set(plugin, captureCallerSurface(plugin))
	} catch (cause) {
		releaseConstructionFrame(frame, cause)
		throw cause
	}
	releaseConstructionFrame(frame)
	return plugin
}

/** @internal Return the generation Context without exposing a public construction symbol. */
export function getPluginGenerationContext(plugin: BasePlugin): PluginContext {
	return stateOf(plugin).ctx
}

/** @internal Resolve true owner generation/part Context and committed DI bindings, penetrating CallReceiver facades. */
export function resolvePluginDecoratorContext(self: unknown): Readonly<{
	ownerCtx: PluginContext
	declaredRequirements: ReadonlySet<string>
	resolvedByRequirement: ReadonlyMap<string, BasePlugin>
}> {
	const part = getPluginPartDecoratorContext(self)
	if (part) return part
	if (self && typeof self === 'object') {
		let state = instanceState.get(self as BasePlugin)
		if (!state && resolveFacadeTarget) {
			const target = resolveFacadeTarget(self as BasePlugin)
			if (target) state = instanceState.get(target)
		}
		if (state) {
			return {
				ownerCtx: state.ctx,
				declaredRequirements: state.declaredRequirements,
				resolvedByRequirement: state.resolvedByRequirement,
			}
		}
	}
	throw new Error(
		'[pluxel/core] pluginMethodDecorator requires a BasePlugin or PluginPart instance',
	)
}

/** @internal Project a validated composite config into one Plugin generation and its Parts. */
export function assignValidatedPluginConfig(
	plugin: BasePlugin,
	definition: PluginConfigDefinition,
	value: unknown,
): void {
	const state = stateOf(plugin)
	if (definition.parts.length === 0) {
		state.parts.assignConfig(value, definition, undefined)
		return
	}
	// Capture declaration order only after every Part and the owner accepted their fields.
	const fields: ConfigFieldBinding[] = []
	state.parts.assignConfig(value, definition.owner, fields)
	state.configFields = fields
}

export function notifyPluginConfigGeneration(
	plugin: BasePlugin,
	desired: Readonly<Record<string, unknown>>,
): Promise<PluginConfigNotificationResult> {
	const state = stateOf(plugin)
	return notifyPluginConfigFields(state.ctx, state.configFields, desired)
}

/** @internal Return the ordinary property keys captured when generation construction completed. */
export function getPluginGenerationCallerSurface(plugin: BasePlugin): readonly PropertyKey[] {
	stateOf(plugin)
	const surface = callerSurfaceByInstance.get(plugin)
	if (!surface) throw new TypeError('[pluxel/core] Plugin generation caller surface is not ready')
	return surface
}

/** @internal Resolve a caller facade back to its provider generation without WeakMap churn. */
export function setPluginGenerationFacadeResolver(
	resolver: (facade: BasePlugin) => BasePlugin | undefined,
): void {
	resolveFacadeTarget = resolver
}

const noop = () => {}

function createScopedInitSignal(
	actorSignal: AbortSignal,
	ownerSignal: AbortSignal,
): Readonly<{ signal: AbortSignal; dispose(): void }> {
	if (actorSignal.aborted) {
		return { signal: actorSignal, dispose: noop }
	}
	if (ownerSignal.aborted) {
		return { signal: ownerSignal, dispose: noop }
	}
	const controller = new AbortController()
	const onActorAbort = () => controller.abort(actorSignal.reason)
	const onOwnerAbort = () => controller.abort(ownerSignal.reason)
	actorSignal.addEventListener('abort', onActorAbort, { once: true })
	ownerSignal.addEventListener('abort', onOwnerAbort, { once: true })
	return {
		signal: controller.signal,
		dispose() {
			actorSignal.removeEventListener('abort', onActorAbort)
			ownerSignal.removeEventListener('abort', onOwnerAbort)
		},
	}
}

/** @internal Create the lifecycle adapter for one already-constructed generation. */
export function getPluginLifecycleAdapter(plugin: BasePlugin): PluginLifecycleAdapter {
	const state = stateOf(plugin)
	const ctx = state.ctx
	const initFn = (
		plugin as unknown as {
			init?: (init: PluginInit) => PluginCleanup | Promise<PluginCleanup>
		}
	).init
	const hasParts = state.parts.partContexts.size > 0
	const hasInit = typeof initFn === 'function'
	const extended = ctx as unknown as { onError?: (cb: (err: unknown) => void) => unknown }
	const onError = extended.onError
	return {
		init:
			hasParts || hasInit
				? async (actorSignal) => {
						const scopedSignal = createScopedInitSignal(actorSignal, ctx.signal)
						try {
							if (hasParts) await startPluginParts(state.parts, scopedSignal.signal)
							if (hasInit) {
								const window = openPluginInitWindow(ctx, scopedSignal.signal)
								let cleanup: PluginCleanup
								try {
									cleanup = await initFn.call(plugin, window.init)
								} finally {
									window.close()
								}
								await adoptCleanup(ctx, cleanup)
							}
						} finally {
							scopedSignal.dispose()
						}
					}
				: undefined,
		drain: () => drainPluginGeneration(ctx, state.parts.partContexts),
		subscribeErrors:
			typeof onError === 'function'
				? (cb) => {
						const off = onError.call(ctx, cb)
						return typeof off === 'function' ? (off as () => void) : undefined
					}
				: undefined,
	}
}

/** Close admission on the generation and all its Parts before awaiting in-flight calls. */
function closeGenerationInvocations(
	ctx: Context,
	parts: ReadonlySet<Context>,
	close: (owner: Context) => void | Promise<void>,
): void | Promise<unknown> {
	const pending = close(ctx)
	if (parts.size === 0) return pending
	const drains = [pending]
	for (const part of parts) drains.push(close(part))
	return Promise.all(drains)
}

// Both endpoint actors must finish the same attachment before either releases its own resources.
const attachmentDrains = new WeakMap<Context, Set<() => Promise<void>>>()

export function generationAttachmentDrains(ctx: Context): Set<() => Promise<void>> {
	let drains = attachmentDrains.get(ctx)
	if (!drains) attachmentDrains.set(ctx, (drains = new Set()))
	return drains
}

export async function drainPluginGeneration(
	ctx: Context,
	parts: ReadonlySet<Context>,
): Promise<void> {
	const drains = attachmentDrains.get(ctx)
	if (drains?.size) await Promise.all(Array.from(drains, (close) => close()))
	const owners = closeGenerationInvocations(ctx, parts, closeOwnerInvocations)
	if (owners) await owners
	try {
		await ctx.effects.dispose()
	} finally {
		const consumers = closeGenerationInvocations(ctx, parts, closeConsumerInvocations)
		if (consumers) await consumers
	}
}
