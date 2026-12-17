import {
	BasePlugin,
	PLUXEL_SPEC,
	Plugin,
	PluginPart,
	type Context,
	type PluginContext,
	type PluginInit,
	type PluginPartClass,
} from '@pluxel/core'
import { expectTypeOf } from 'vitest'

@Plugin({ displayName: 'PluginPart author-surface type provider' })
class TypeProvider extends BasePlugin {}

class TypeLeaf extends PluginPart<TypeBranch> {
	constructor(private readonly provider: TypeProvider) {
		super()
	}

	immediateHost(): TypeBranch {
		return this.parent
	}

	contextSignal(): AbortSignal {
		return this.ctx.signal
	}

	callerContext(): PluginContext | undefined {
		return this.ctx.caller
	}

	providerProjection(): TypeProvider {
		return this.provider
	}
}

class TypeBranch extends PluginPart<TypeOwner> {
	readonly leaf = this.$use.part(TypeLeaf)

	protected exerciseAuthorDsl(): void {
		void this.ctx
		void this.parent
		void this.$use
		// @ts-expect-error this.parts was replaced by this.$use.part().
		void this.parts
		// @ts-expect-error this.plugins was moved to init(init: PluginInit).
		void this.plugins
		// @ts-expect-error this.configs was split between this.$use.config() and init(init).
		void this.configs
	}

	status(): 'ready' {
		return 'ready'
	}

	protected override init(init: PluginInit) {
		expectTypeOf(init.signal).toEqualTypeOf<AbortSignal>()
	}
}

@Plugin({ displayName: 'PluginPart author-surface type owner' })
class TypeOwner extends BasePlugin {
	readonly branch = this.$use.part(TypeBranch)

	ownerContext(): PluginContext {
		return this.ctx
	}

	protected checkRemovedDsl(): void {
		// @ts-expect-error this.parts was removed from BasePlugin.
		void this.parts
		// @ts-expect-error this.plugins was removed from BasePlugin.
		void this.plugins
		// @ts-expect-error this.configs was removed from BasePlugin.
		void this.configs
	}
}

@Plugin()
class WrongOwner extends BasePlugin {
	// @ts-expect-error TypeLeaf needs the immediate TypeBranch host with status().
	readonly leaf = this.$use.part(TypeLeaf)
}
void WrongOwner

class ForkablePart extends PluginPart<TypeOwner> {
	static readonly [PLUXEL_SPEC] = { forkable: true } as const
}

@Plugin()
class MountsForkablePart extends BasePlugin {
	// @ts-expect-error PluginPart cannot declare forkable: true in [PLUXEL_SPEC].
	readonly bad = this.$use.part(ForkablePart)
}
void MountsForkablePart

// @ts-expect-error PluginPart cannot declare forkable: true when checked as PluginPartClass.
export const invalidPartClass: PluginPartClass = ForkablePart

// @ts-expect-error Arbitrary structural owners are not valid PluginPart hosts.
class InvalidStructuralHostPart extends PluginPart<{ readonly ctx: Context }> {}

// @ts-expect-error BasePlugin no longer accepts a legacy Context type parameter.
class LegacyGenericPlugin extends BasePlugin<PluginContext> {}
// @ts-expect-error PluginPart no longer accepts a legacy second Context type parameter.
class LegacyGenericPart extends PluginPart<TypeOwner, PluginContext> {}
void [LegacyGenericPlugin, LegacyGenericPart]

expectTypeOf(TypeLeaf).toExtend<PluginPartClass<TypeLeaf>>()
expectTypeOf<TypeOwner['branch']>().toEqualTypeOf<TypeBranch>()
expectTypeOf<TypeBranch['leaf']>().toEqualTypeOf<TypeLeaf>()
expectTypeOf<ReturnType<TypeLeaf['immediateHost']>>().toEqualTypeOf<TypeBranch>()
expectTypeOf<ReturnType<TypeLeaf['contextSignal']>>().toEqualTypeOf<AbortSignal>()
expectTypeOf<ReturnType<TypeLeaf['callerContext']>>().toEqualTypeOf<PluginContext | undefined>()
expectTypeOf<ReturnType<TypeBranch['status']>>().toEqualTypeOf<'ready'>()
expectTypeOf<ReturnType<TypeOwner['ownerContext']>>().toEqualTypeOf<PluginContext>()

const assertExternalSurface = () => {
	const part = null as unknown as TypeBranch
	const owner = null as unknown as TypeOwner

	part.status()
	owner.ownerContext()
	void owner.ctx

	// @ts-expect-error Part Context is available only inside its subclass.
	void part.ctx
	// @ts-expect-error The immediate parent is available only inside its Part subclass.
	void part.parent
	// @ts-expect-error Composition handle is available only inside its Part subclass.
	void part.$use
	// @ts-expect-error PluginPart lifecycle hooks remain protected.
	void part.init

	// @ts-expect-error Composition handle is an author-only subclass DSL.
	void owner.$use
	// @ts-expect-error Plugin lifecycle hooks remain protected.
	void owner.init
}
void assertExternalSurface
void InvalidStructuralHostPart
