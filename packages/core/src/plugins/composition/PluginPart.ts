import type { ValibotSchemaV1 } from '../../services/config/standardSchema'
import type { Context, PluginContext } from '../../context/Context'
import { createOwnerContext } from '../../context/context-factory'
import { EFFECTS_CHILD_SCOPE } from '../../internal/effects-child-scope'
import { EFFECTS_PART_PATH } from '../../internal/effects-part-path'
import type { ConfigSchemaGuard } from '../../services/config/secret'
import {
	EffectsDisposedError,
	invokeDisposableLike,
	isDisposableLike,
	type EffectsMeta,
	type EffectsScope,
} from '../../services/effects/EffectsService'
import { pluginDefinitionIndexKey } from '../runtime/identity'
import {
	configPartKeys,
	EMPTY_PART_PATH,
	NO_CONFIG_PARTS,
	type PartConfigDeclaration,
	type PluginPartClass,
	type PluginPartDefinitionNode,
	type PluginPartDefinitionTree,
} from '../runtime/part-definition'
import type { ConfigHandle } from '../spec'
import type { BasePlugin, PluginCleanup, PluginRequirementResolver } from './BasePlugin'
import { assignPluginConfigField, type ConfigFieldBinding } from './ConfigUpdate'
import { inheritPinnedPluginInfo } from './context-projection'
import { openPluginInitWindow, type PluginInit } from './PluginInit'

type PartPath = readonly string[]
type PluginPartParent = BasePlugin | PluginPart<any>

const CONFIG_SENTINEL = Symbol('pluxel:config:sentinel')
const SENTINEL = Object.freeze(
	Object.defineProperty(Object.create(null) as Record<PropertyKey, unknown>, CONFIG_SENTINEL, {
		value: true,
	}),
)

type PartConstructionFrame = {
	readonly expectedPart: PluginPartClass
	readonly ctx: PluginContext
	readonly parent: PluginPartParent
	readonly path: PartPath
	readonly ancestry: ReadonlySet<Function>
	readonly definitions: PluginPartDefinitionTree
	readonly resolveRequirement: PluginRequirementResolver
	readonly resolvedByRequirement: ReadonlyMap<string, BasePlugin>
	readonly declaredRequirements: ReadonlySet<string>
	readonly partContexts: Set<Context>
	consumed: boolean
}

const partConstructionStack: PartConstructionFrame[] = []

type ChildScopeFactory = {
	[EFFECTS_CHILD_SCOPE](ctx: Context, meta?: EffectsMeta): EffectsScope
}

type PartEntry = Readonly<{
	readonly fieldName: string
	readonly instance: PluginPart<any>
	readonly parts: PluginPartsRuntime<any>
	readonly definition: PluginPartDefinitionNode
}>

function releasePartConstructionFrame(frame: PartConstructionFrame, cause?: unknown): void {
	const popped = partConstructionStack.pop()
	if (popped === frame) return
	partConstructionStack.length = 0
	throw new Error('[pluxel/core] PluginPart construction stack was corrupted', { cause })
}

function createPartContext(parent: Context, path: PartPath): PluginContext {
	const key = path.at(-1)!
	const factory = parent.effects as unknown as ChildScopeFactory
	const createScope = factory[EFFECTS_CHILD_SCOPE]
	if (typeof createScope !== 'function') {
		throw new TypeError('[pluxel/core] Effects scope cannot create an owner-bound child scope')
	}
	const ctx = createOwnerContext(parent, `${parent.name}.${key}`, (owner) => ({
		effects: createScope.call(factory, owner, {
			tag: `part:${path.join('.')}`,
			[EFFECTS_PART_PATH]: path,
		} as EffectsMeta),
		logger: parent.logger.with({ partPath: path.join('.') }),
	})) as PluginContext
	inheritPinnedPluginInfo(ctx, parent)
	Object.preventExtensions(ctx)
	return ctx
}

function isCleanup(value: unknown): value is Exclude<PluginCleanup, void> {
	return typeof value === 'function' || isDisposableLike(value)
}

async function adoptPartCleanup(effects: EffectsScope, resource: PluginCleanup): Promise<void> {
	if (resource === undefined) return
	if (!isCleanup(resource)) {
		throw new TypeError('[pluxel/core] PluginPart init() returned an invalid cleanup resource')
	}
	try {
		if (typeof resource === 'function') effects.defer(resource)
		else effects.own(resource)
	} catch (error) {
		if (!(error instanceof EffectsDisposedError)) throw error
		try {
			if (typeof resource === 'function') await resource()
			else await invokeDisposableLike(resource)
		} catch (cause) {
			throw new Error('Late PluginPart init cleanup failed', { cause })
		}
	}
}

class PluginPartInitError extends Error {
	override readonly name = 'PluginPartInitError'
	readonly code = 'plugin_part_init_failed'
	readonly partPath: readonly string[]

	constructor(path: readonly string[], cause: unknown) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(`PluginPart ${path.join('.')} failed to initialize: ${detail}`, { cause })
		this.partPath = Object.freeze([...path])
	}
}

class PluginPartConstructionError extends Error {
	override readonly name = 'PluginPartConstructionError'
	readonly code = 'plugin_part_construction_failed'
	readonly partPath: readonly string[]

	constructor(path: readonly string[], cause: unknown) {
		const detail = cause instanceof Error ? cause.message : String(cause)
		super(`PluginPart ${path.join('.')} failed to construct: ${detail}`, { cause })
		this.partPath = Object.freeze([...path])
	}
}

declare const PART_PARENT: unique symbol

/** Construction-only composition handle exposed as `this.$use` on `BasePlugin` and `PluginPart`. */
export interface PluginUse<Parent extends PluginPartParent> {
	readonly [PART_PARENT]: Parent
	/** Declare this owner's single Valibot object config schema in a class field initializer. */
	config<TSchema extends ValibotSchemaV1>(
		schema: TSchema & ConfigSchemaGuard<NoInfer<TSchema>>,
	): ConfigHandle<TSchema>
	/** Mount a child `PluginPart` in a class field initializer. */
	part<P extends PluginPart<any>>(
		this: { readonly [PART_PARENT]: NoInfer<P>[typeof PART_PARENT] },
		Part: PluginPartClass<P>,
	): P
}

interface PluginPartsRuntime<Parent extends PluginPartParent> {
	readonly [PART_PARENT]: Parent
}

class PluginPartsRuntime<Parent extends PluginPartParent> implements PluginUse<Parent> {
	readonly #entries: PartEntry[] = []
	#cursor = 0
	#finalized = false
	#configUsed = false

	constructor(
		readonly parent: Parent,
		private readonly ctx: PluginContext,
		private readonly path: PartPath,
		private readonly ancestry: ReadonlySet<Function>,
		private readonly definitions: PluginPartDefinitionTree,
		private readonly resolveRequirement: PluginRequirementResolver,
		private readonly resolvedByRequirement: ReadonlyMap<string, BasePlugin>,
		readonly partContexts: Set<Context>,
	) {}

	config<TSchema extends ValibotSchemaV1>(
		_schema: TSchema & ConfigSchemaGuard<NoInfer<TSchema>>,
	): ConfigHandle<TSchema> {
		if (this.#finalized) {
			throw new Error('[pluxel/core] this.$use.config() is only available during construction')
		}
		if (this.#configUsed) {
			throw new Error('[pluxel/core] A Plugin or PluginPart may only call this.$use.config() once')
		}
		this.#configUsed = true
		return SENTINEL as ConfigHandle<TSchema>
	}

	part<P extends PluginPart<any>>(Part: PluginPartClass<P>): P {
		if (this.#finalized) {
			throw new Error('[pluxel/core] this.$use.part() is only available during construction')
		}
		const fact = this.definitions[this.#cursor]
		if (!fact) {
			throw new Error(
				'[pluxel/core] this.$use.part() was not lowered. Keep it in a normal class field and use the Pluxel toolchain.',
			)
		}
		if (fact.Part !== Part) {
			throw new Error(
				`[pluxel/core] Part occurrence mismatch at ${[...this.path, fact.fieldName].join('.')}`,
			)
		}
		if (this.ancestry.has(Part)) {
			throw new Error(
				`[pluxel/core] PluginPart containment cycle at ${[...this.path, fact.fieldName].join('.')}`,
			)
		}
		this.#cursor++
		const childPath = Object.freeze([...this.path, fact.fieldName])
		const ctx = createPartContext(this.ctx, childPath)
		this.partContexts.add(ctx)
		const ancestry = new Set([...this.ancestry, Part])
		const declaredRequirements = new Set(fact.requires.map(pluginDefinitionIndexKey))
		const frame: PartConstructionFrame = {
			expectedPart: Part,
			ctx,
			parent: this.parent,
			path: childPath,
			ancestry,
			definitions: fact.parts,
			resolveRequirement: this.resolveRequirement,
			resolvedByRequirement: this.resolvedByRequirement,
			declaredRequirements,
			partContexts: this.partContexts,
			consumed: false,
		}
		let instance: P
		let childParts: PluginPartsRuntime<any>
		partConstructionStack.push(frame)
		try {
			const dependencies = fact.requires.map((requirement) =>
				this.resolveRequirement(requirement, ctx),
			)
			instance = Reflect.construct(Part, dependencies, Part) as P
			if (!frame.consumed || !(instance instanceof PluginPart)) {
				throw new TypeError(`[pluxel/core] ${Part.name || '<anonymous>'} must extend PluginPart`)
			}
			childParts = pluginPartStateOf(instance).parts
			childParts.finalize()
		} catch (cause) {
			releasePartConstructionFrame(frame, cause)
			if (cause instanceof PluginPartConstructionError) throw cause
			throw new PluginPartConstructionError(childPath, cause)
		}
		releasePartConstructionFrame(frame)
		this.#entries.push(
			Object.freeze({ fieldName: fact.fieldName, instance, parts: childParts, definition: fact }),
		)
		return instance
	}

	finalize(): void {
		this.#finalized = true
		if (this.#cursor === this.definitions.length) return
		const missing = this.definitions.slice(this.#cursor).map((item) => item.fieldName)
		throw new Error(
			`[pluxel/core] Lowered PluginPart fields were not constructed: ${missing.join(', ')}`,
		)
	}

	async start(signal: AbortSignal): Promise<void> {
		for (const entry of this.#entries) {
			await entry.parts.start(signal)
			await startPluginPart(entry.instance, signal)
		}
	}

	assignConfig(
		value: unknown,
		declaration: PartConfigDeclaration | undefined,
		fields: ConfigFieldBinding[] | undefined,
	): void {
		const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
		const childKeys = configPartKeys(this.definitions)
		if (childKeys !== NO_CONFIG_PARTS) {
			for (const entry of this.#entries) {
				if (Object.hasOwn(childKeys, entry.fieldName))
					entry.parts.assignConfig(record[entry.fieldName], entry.definition.config, fields)
			}
		}
		if (declaration) {
			const field = assignPluginConfigField({
				target: this.parent,
				fieldName: declaration.fieldName,
				schema: declaration.schema,
				value: record,
				ctx: this.ctx,
				path: this.path,
				childKeys,
			})
			fields?.push(field)
		}
	}
}

type PluginPartState = {
	readonly ctx: PluginContext
	readonly parent: PluginPartParent
	readonly path: PartPath
	readonly parts: PluginPartsRuntime<any>
	readonly declaredRequirements: ReadonlySet<string>
	readonly resolvedByRequirement: ReadonlyMap<string, BasePlugin>
}

const pluginPartState = new WeakMap<PluginPart<any>, PluginPartState>()

function pluginPartStateOf(part: PluginPart<any>): PluginPartState {
	const state = pluginPartState.get(part)
	if (!state) throw new TypeError('[pluxel/core] Invalid PluginPart instance')
	return state
}

/** @internal Decorator runtime lookup for `PluginPart` instances. */
export function getPluginPartDecoratorContext(value: unknown):
	| Readonly<{
			ownerCtx: PluginContext
			declaredRequirements: ReadonlySet<string>
			resolvedByRequirement: ReadonlyMap<string, BasePlugin>
	  }>
	| undefined {
	if (!value || typeof value !== 'object') return undefined
	const state = pluginPartState.get(value as PluginPart<any>)
	if (!state) return undefined
	return {
		ownerCtx: state.ctx,
		declaredRequirements: state.declaredRequirements,
		resolvedByRequirement: state.resolvedByRequirement,
	}
}

export interface PluginPart<Parent extends PluginPartParent = BasePlugin> {
	/** Type-only witness for checking the immediate parent at the mount. */
	readonly [PART_PARENT]: Parent
}

export abstract class PluginPart<Parent extends PluginPartParent = BasePlugin> {
	protected constructor() {
		const frame = partConstructionStack.at(-1)
		if (!frame || frame.consumed || new.target !== frame.expectedPart) {
			throw new Error('[pluxel/core] PluginPart instances can only be constructed by Core')
		}
		frame.consumed = true
		const parts = new PluginPartsRuntime<this>(
			this,
			frame.ctx,
			frame.path,
			frame.ancestry,
			frame.definitions,
			frame.resolveRequirement,
			frame.resolvedByRequirement,
			frame.partContexts,
		)
		pluginPartState.set(this, {
			ctx: frame.ctx,
			parent: frame.parent,
			path: frame.path,
			parts,
			declaredRequirements: frame.declaredRequirements,
			resolvedByRequirement: frame.resolvedByRequirement,
		})
	}

	protected get ctx(): PluginContext {
		return pluginPartStateOf(this).ctx
	}

	protected get parent(): Parent {
		return pluginPartStateOf(this).parent as Parent
	}

	protected get $use(): PluginUse<this> {
		return pluginPartStateOf(this).parts
	}

	protected init?(_init: PluginInit): PluginCleanup | Promise<PluginCleanup>
}

async function startPluginPart(part: PluginPart<any>, signal: AbortSignal): Promise<void> {
	const state = pluginPartStateOf(part)
	const initFn = (
		part as unknown as { init?: (init: PluginInit) => PluginCleanup | Promise<PluginCleanup> }
	).init
	if (typeof initFn !== 'function') return
	const window = openPluginInitWindow(state.ctx, signal, state.path)
	let cleanup: PluginCleanup
	try {
		try {
			cleanup = await initFn.call(part, window.init)
		} finally {
			window.close()
		}
		await adoptPartCleanup(state.ctx.effects, cleanup)
	} catch (error) {
		if (error instanceof PluginPartInitError) throw error
		throw new PluginPartInitError(state.path, error)
	}
}

export function createRootPluginParts(
	plugin: BasePlugin,
	ctx: PluginContext,
	definitions: PluginPartDefinitionTree,
	resolveRequirement: PluginRequirementResolver,
	resolvedByRequirement: ReadonlyMap<string, BasePlugin>,
	partContexts: Set<Context>,
): PluginPartsRuntime<BasePlugin> {
	return new PluginPartsRuntime(
		plugin,
		ctx,
		EMPTY_PART_PATH,
		new Set([plugin.constructor]),
		definitions,
		resolveRequirement,
		resolvedByRequirement,
		partContexts,
	)
}

export function finalizePluginParts(host: PluginUse<BasePlugin>): void {
	;(host as PluginPartsRuntime<BasePlugin>).finalize()
}

export function startPluginParts(host: PluginUse<BasePlugin>, signal: AbortSignal): Promise<void> {
	return (host as PluginPartsRuntime<BasePlugin>).start(signal)
}

export type { PluginPartClass } from '../runtime/part-definition'
