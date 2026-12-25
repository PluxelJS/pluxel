import type { Context, PluginContext } from '../../context/Context'
import { resolvePluginDecoratorContext, type BasePlugin } from '../composition/BasePlugin'
import { createCallerGenerationView } from '../composition/caller-view'
import { pluginDefinitionIndexKey } from '../runtime/identity'
import type { Identifier, PluginToken } from '../types'

type AnyFn = (...args: unknown[]) => unknown

export interface PluginMethodDecoratorSpec<T extends BasePlugin, TState> {
	/**
	 * Lazily initialize per-generation method state bound to `(ownerCtx, method)`.
	 * If `setup` throws, the failure is NOT cached and subsequent calls retry.
	 */
	readonly setup: (provider: T, ownerCtx: PluginContext, method: string | symbol) => TState
	/** Invoke the decorated method with the cached per-generation state and caller-bound provider facade. */
	readonly invoke: (
		this: unknown,
		original: AnyFn,
		state: TState,
		provider: T,
		method: string | symbol,
		...args: unknown[]
	) => unknown
}

function resolveCommittedDependency<T extends BasePlugin>(
	self: unknown,
	depToken: Identifier<T> & PluginToken,
): Readonly<{ ownerCtx: PluginContext; provider: T }> {
	const { ownerCtx, declaredRequirements, resolvedByRequirement } =
		resolvePluginDecoratorContext(self)
	const depAddress = depToken.definitionAddress()
	const depKey = pluginDefinitionIndexKey(depAddress)
	const depLabel = depToken.name || depAddress.exportName
	if (!declaredRequirements.has(depKey)) {
		throw new Error(
			`[pluxel/core] Method decorator requires ${depLabel} as a constructor dependency on the owning Plugin or PluginPart (for example: constructor(private readonly _dep: ${depLabel}))`,
		)
	}
	const raw = resolvedByRequirement.get(depKey)
	if (!raw) {
		throw new Error(
			`[pluxel/core] Committed dependency ${depLabel} is missing on generation ${ownerCtx.pluginInfo.displayName}`,
		)
	}
	return {
		ownerCtx,
		provider: createCallerGenerationView(raw, ownerCtx) as T,
	}
}

/**
 * Helper for writing DI-compliant cross-plugin method decorators:
 * - penetrates `CallReceiver` facades to identify the true owning Plugin or `PluginPart` generation;
 * - verifies `depToken` is declared in the owning class constructor and resolves the committed binding
 *   (honoring `dependencyOverrides` and `providerDefaults`);
 * - optionally manages per-generation `(ownerCtx, method)` state bound to `ownerCtx.effects` without caching `setup` errors.
 */
export function pluginMethodDecorator<T extends BasePlugin>(
	depToken: Identifier<T> & PluginToken,
	fn: (this: unknown, original: AnyFn, dep: T, key: string | symbol, ...args: unknown[]) => unknown,
): MethodDecorator
export function pluginMethodDecorator<T extends BasePlugin, TState>(
	depToken: Identifier<T> & PluginToken,
	spec: PluginMethodDecoratorSpec<T, TState>,
): MethodDecorator
export function pluginMethodDecorator<T extends BasePlugin, TState = never>(
	depToken: Identifier<T> & PluginToken,
	handler:
		| ((
				this: unknown,
				original: AnyFn,
				dep: T,
				key: string | symbol,
				...args: unknown[]
		  ) => unknown)
		| PluginMethodDecoratorSpec<T, TState>,
): MethodDecorator {
	if (typeof handler === 'function') {
		return (_target, key, desc) => {
			const original = (desc as PropertyDescriptor | undefined)?.value
			if (typeof original !== 'function') {
				throw new TypeError(
					`pluginMethodDecorator(${String(depToken)}) can only decorate methods: ${String(key)}`,
				)
			}

			;(desc as PropertyDescriptor).value = function (...args: unknown[]) {
				const { provider } = resolveCommittedDependency(this, depToken)
				return handler.call(this, original, provider, key, ...args)
			}
		}
	}

	if (!handler || typeof handler.setup !== 'function' || typeof handler.invoke !== 'function') {
		throw new TypeError(
			'[pluxel/core] pluginMethodDecorator requires a function or { setup, invoke } specification',
		)
	}

	const slotsByGeneration = new WeakMap<Context, Map<string | symbol, TState>>()

	return (_target, key, desc) => {
		const original = (desc as PropertyDescriptor | undefined)?.value
		if (typeof original !== 'function') {
			throw new TypeError(
				`pluginMethodDecorator(${String(depToken)}) can only decorate methods: ${String(key)}`,
			)
		}

		;(desc as PropertyDescriptor).value = function (...args: unknown[]) {
			const { ownerCtx, provider } = resolveCommittedDependency(this, depToken)
			let byMethod = slotsByGeneration.get(ownerCtx)
			let state: TState
			if (byMethod?.has(key)) {
				state = byMethod.get(key)!
			} else {
				if (ownerCtx.signal.aborted) {
					throw new Error(
						`[pluxel/core] Generation ${ownerCtx.pluginInfo.displayName} is closed; cannot initialize decorated method ${String(key)}`,
					)
				}
				// If setup throws, do NOT cache the failure state.
				state = handler.setup(provider, ownerCtx, key)
				if (!byMethod) {
					byMethod = new Map()
					slotsByGeneration.set(ownerCtx, byMethod)
				}
				const targetMap = byMethod
				// Bind eviction to generation effects; if effects already disposed, do not cache.
				ownerCtx.effects.defer(() => {
					targetMap.delete(key)
				})
				targetMap.set(key, state)
			}
			return handler.invoke.call(this, original, state, provider, key, ...args)
		}
	}
}
