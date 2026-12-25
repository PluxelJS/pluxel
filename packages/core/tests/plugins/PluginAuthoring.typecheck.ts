import { expectTypeOf } from 'vitest'
import * as v from 'valibot'
import {
	BasePlugin,
	Plugin,
	PluginPart,
	definePluginRef,
	isForkablePlugin,
	pluginMethodDecorator,
	secret,
	type ForkablePluginConstructor,
	type PluginAttachmentContext,
	type PluginConstructor,
	type PluginContext,
	type PluginFork,
	type PluginInit,
} from '@pluxel/core'

abstract class AbstractCache extends BasePlugin {
	abstract get(key: string): string | undefined
}

abstract class UnrelatedToken extends BasePlugin {
	abstract ping(): void
}

const CacheConfig = v.object({ ttlMs: v.number() })

// Valid @Plugin({ provides: Abstract, ... }) on subclass with static readonly forkable and pure type $spec.
@Plugin({
	provides: AbstractCache,
	displayName: 'Memory Cache',
	category: 'Storage',
	startTimeoutMs: 5_000,
})
class MemoryCache extends AbstractCache {
	static readonly forkable = true
	declare static readonly $spec: typeof CacheConfig

	private readonly config = this.$use.config(CacheConfig)

	get(key: string): string | undefined {
		return `${key}:${this.config.ttlMs}`
	}
}
void MemoryCache

// isForkablePlugin() compile-time narrowing on dynamic PluginConstructor.
export function narrowDynamicForkable(ctor: PluginConstructor): PluginFork | undefined {
	if (isForkablePlugin(ctor)) {
		expectTypeOf(ctor).toEqualTypeOf<ForkablePluginConstructor<PluginConstructor>>()
		return ctor.fork('east')
	}
	return undefined
}

// @ts-expect-error @Plugin({ provides }) rejects a class that does not extend the abstract token.
@Plugin({ provides: AbstractCache })
class WrongProviderSubclass extends UnrelatedToken {
	ping(): void {}
}
void WrongProviderSubclass

// @ts-expect-error Positional @Plugin(Abstract) overload was removed in favor of { provides }.
@Plugin(AbstractCache)
class LegacyPositional1 extends AbstractCache {
	get(): undefined {
		return undefined
	}
}
void LegacyPositional1

// @ts-expect-error Positional @Plugin(Abstract, opts) overload was removed.
@Plugin(AbstractCache, { displayName: 'Legacy' })
class LegacyPositional2 extends AbstractCache {
	get(): undefined {
		return undefined
	}
}
void LegacyPositional2

// @ts-expect-error forkable option moved from @Plugin() to static readonly forkable = true.
@Plugin({ forkable: true })
class LegacyForkableOption extends BasePlugin {}
void LegacyForkableOption

// @ts-expect-error @Plugin() rejects abstract classes at compile time.
@Plugin()
abstract class DecoratedAbstract extends BasePlugin {}
void DecoratedAbstract

// @ts-expect-error @Plugin() rejects classes that do not extend BasePlugin.
@Plugin()
class NotAPlugin {
	readonly ok = true
}
void NotAPlugin

// @ts-expect-error Mutable `static forkable = true` widens to boolean and is rejected by @Plugin().
@Plugin()
class MutableForkable extends BasePlugin {
	static forkable = true
}
void MutableForkable

// @ts-expect-error `static readonly forkable = false` is rejected by @Plugin().
@Plugin()
class FalseForkable extends BasePlugin {
	static readonly forkable = false
}
void FalseForkable

const BadPrimitive = v.string()
// @ts-expect-error Primitive schema shorthand in $spec is rejected by @Plugin().
@Plugin()
class InvalidSpecPrimitive extends BasePlugin {
	declare static readonly $spec: typeof BadPrimitive
}
void InvalidSpecPrimitive

// @ts-expect-error Primitive schema in $spec.config is rejected by @Plugin().
@Plugin()
class InvalidSpecCompositePrimitive extends BasePlugin {
	declare static readonly $spec: { readonly config: typeof BadPrimitive }
}
void InvalidSpecCompositePrimitive

const TokenSecret = secret(v.string())
const BadSecretConfig = v.object({ keys: v.array(TokenSecret) })
// @ts-expect-error Positional secret() in $spec is rejected by @Plugin().
@Plugin()
class InvalidSpecSecret extends BasePlugin {
	declare static readonly $spec: typeof BadSecretConfig
}
void InvalidSpecSecret

const NamedPartConfig = v.object({ enabled: v.boolean() })
class NamedPart extends PluginPart {
	declare static readonly $spec: typeof NamedPartConfig
}
const CollidingConfig = v.object({ child: v.string() })
// @ts-expect-error Owner config key colliding with Part field name is rejected by @Plugin().
@Plugin()
class CollidingSpecOwner extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof CollidingConfig
		readonly parts: { readonly child: typeof NamedPart }
	}
}
void CollidingSpecOwner

// PluginContext.caller narrowed to PluginContext | undefined and PluginContext.signal: AbortSignal.
const CacheRef = definePluginRef<AbstractCache>()

@Plugin()
class LifecycleSurface extends BasePlugin {
	protected override init(setup: PluginInit) {
		expectTypeOf(this.ctx).toEqualTypeOf<PluginContext>()
		expectTypeOf(this.ctx.caller).toEqualTypeOf<PluginContext | undefined>()
		expectTypeOf(this.ctx.signal).toEqualTypeOf<AbortSignal>()
		expectTypeOf(setup.signal).toEqualTypeOf<AbortSignal>()

		const optionalCache = setup.optional(CacheRef)
		expectTypeOf(optionalCache).toEqualTypeOf<AbstractCache | undefined>()

		setup.attachTo(CacheRef, (cache, ctx) => {
			expectTypeOf(cache).toEqualTypeOf<AbstractCache>()
			expectTypeOf(ctx).toEqualTypeOf<PluginAttachmentContext>()
			expectTypeOf(ctx.signal).toEqualTypeOf<AbortSignal>()
			const disposable: Disposable = { [Symbol.dispose]() {} }
			return disposable
		})

		const asyncDisposable: AsyncDisposable = { async [Symbol.asyncDispose]() {} }
		return asyncDisposable
	}
}
void LifecycleSurface

// pluginMethodDecorator: direct function and { setup, invoke } overloads.
export const directDecorator: MethodDecorator = pluginMethodDecorator(
	AbstractCache,
	function (original, dep, key, ...args) {
		expectTypeOf(dep).toEqualTypeOf<AbstractCache>()
		expectTypeOf(key).toEqualTypeOf<string | symbol>()
		return original.apply(this, args)
	},
)

export const statefulDecorator: MethodDecorator = pluginMethodDecorator(AbstractCache, {
	setup(provider, ownerCtx, method) {
		expectTypeOf(provider).toEqualTypeOf<AbstractCache>()
		expectTypeOf(ownerCtx).toEqualTypeOf<PluginContext>()
		expectTypeOf(method).toEqualTypeOf<string | symbol>()
		return { hits: 0 }
	},
	invoke(original, state, provider, method, ...args) {
		expectTypeOf(state).toEqualTypeOf<{ hits: number }>()
		expectTypeOf(provider).toEqualTypeOf<AbstractCache>()
		expectTypeOf(method).toEqualTypeOf<string | symbol>()
		state.hits++
		return original.apply(this, args)
	},
})

class PlainClass {
	ping(): void {}
}

// @ts-expect-error pluginMethodDecorator requires a PluginToken, not an arbitrary class.
export const badTokenDecorator = pluginMethodDecorator(PlainClass, (orig, _dep, _k, ...args) =>
	orig(...args),
)

// @ts-expect-error pluginMethodDecorator spec requires both setup and invoke.
export const badSpecDecorator = pluginMethodDecorator(AbstractCache, {
	setup: () => ({}),
})
