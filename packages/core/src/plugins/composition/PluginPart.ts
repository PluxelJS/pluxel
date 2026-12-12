import type { Context, PluginContext } from '../../context/Context'
import { createOwnerContext } from '../../context/context-factory'
import type { BasePlugin, PluginCleanup, PluginRequirementResolver } from './BasePlugin'
import { createPluginConfigs, type PluginConfigs } from './PluginConfigs'
import { assignPluginConfigField, type ConfigFieldBinding } from './ConfigUpdate'
import { closePluginInit, openPluginInit } from './init-window'
import { OptionalPluginBindings } from './OptionalPluginBindings'
import {
	configPartKeys,
	EMPTY_PART_PATH,
	NO_CONFIG_PARTS,
	type PartConfigDeclaration,
	type PluginPartClass,
	type PluginPartDefinitionNode,
	type PluginPartDefinitionTree,
} from '../runtime/part-definition'
import {
	EffectsDisposedError,
	type EffectsMeta,
	type EffectsScope,
} from '../../services/effects/EffectsService'
import { inheritPinnedPluginInfo } from './context-projection'
import { EFFECTS_CHILD_SCOPE } from '../../internal/effects-child-scope'
import { EFFECTS_PART_PATH } from '../../internal/effects-part-path'

type PartPath = readonly string[]
type PluginPartParent = BasePlugin | PluginPart<any, any>

type PartConstructionFrame = {
	readonly expectedPart: PluginPartClass
	readonly ctx: Context
	readonly parent: PluginPartParent
	readonly path: PartPath
	readonly ancestry: ReadonlySet<Function>
	readonly definitions: PluginPartDefinitionTree
	readonly resolveRequirement: PluginRequirementResolver
	readonly partContexts: Set<Context>
	consumed: boolean
}

const partConstructionStack: PartConstructionFrame[] = []

type ChildScopeFactory = {
	[EFFECTS_CHILD_SCOPE](ctx: Context, meta?: EffectsMeta): EffectsScope
}

type PartEntry = Readonly<{
	readonly fieldName: string
	readonly instance: PluginPart<any, any>
	readonly parts: PluginPartsRuntime<any>
	readonly definition: PluginPartDefinitionNode
}>

function releasePartConstructionFrame(frame: PartConstructionFrame, cause?: unknown): void {
	const popped = partConstructionStack.pop()
	if (popped === frame) return
	partConstructionStack.length = 0
	throw new Error('[pluxel/core] PluginPart construction stack was corrupted', { cause })
}

function createPartContext(parent: Context, path: PartPath): Context {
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
	}))
	inheritPinnedPluginInfo(ctx, parent)
	Object.preventExtensions(ctx)
	return ctx
}

function isCleanup(value: unknown): value is Exclude<PluginCleanup, void> {
	return (
		typeof value === 'function' ||
		Boolean(
			value &&
			typeof value === 'object' &&
			typeof (value as { dispose?: unknown }).dispose === 'function',
		)
	)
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
			else await resource.dispose()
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

/** @internal Author DSL type; intentionally absent from package root exports. */
export interface PluginParts<Parent extends PluginPartParent> {
	readonly [PART_PARENT]: Parent
	use<P extends PluginPart<any, any>>(
		this: { readonly [PART_PARENT]: NoInfer<P>[typeof PART_PARENT] },
		Part: PluginPartClass<P>,
	): P
}

interface PluginPartsRuntime<Parent extends PluginPartParent> {
	readonly [PART_PARENT]: Parent
}

class PluginPartsRuntime<Parent extends PluginPartParent> implements PluginParts<Parent> {
	readonly #entries: PartEntry[] = []
	#cursor = 0

	constructor(
		readonly parent: Parent,
		private readonly ctx: Context,
		private readonly path: PartPath,
		private readonly ancestry: ReadonlySet<Function>,
		private readonly definitions: PluginPartDefinitionTree,
		private readonly resolveRequirement: PluginRequirementResolver,
		readonly partContexts: Set<Context>,
	) {}

	use<P extends PluginPart<any, any>>(Part: PluginPartClass<P>): P {
		const fact = this.definitions[this.#cursor]
		if (!fact) {
			throw new Error(
				'[pluxel/core] parts.use() was not lowered. Keep it in a normal class field and use the Pluxel toolchain.',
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
		const frame: PartConstructionFrame = {
			expectedPart: Part,
			ctx,
			parent: this.parent,
			path: childPath,
			ancestry,
			definitions: fact.parts,
			resolveRequirement: this.resolveRequirement,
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
	readonly ctx: Context
	readonly parent: PluginPartParent
	readonly path: PartPath
	readonly parts: PluginPartsRuntime<any>
	initActive: boolean
	optional?: OptionalPluginBindings
	configs?: PluginConfigs
}

const pluginPartState = new WeakMap<PluginPart<any, any>, PluginPartState>()

function pluginPartStateOf(part: PluginPart<any, any>): PluginPartState {
	const state = pluginPartState.get(part)
	if (!state) throw new TypeError('[pluxel/core] Invalid PluginPart instance')
	return state
}

export interface PluginPart<
	Parent extends PluginPartParent = BasePlugin,
	// oxlint-disable-next-line no-unused-vars -- Must match the merged abstract class type parameters.
	C extends Context = PluginContext,
> {
	/** Type-only witness for checking the immediate parent at the mount. */
	readonly [PART_PARENT]: Parent
}

export abstract class PluginPart<
	Parent extends PluginPartParent = BasePlugin,
	C extends Context = PluginContext,
> {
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
			frame.partContexts,
		)
		pluginPartState.set(this, {
			ctx: frame.ctx,
			parent: frame.parent,
			path: frame.path,
			parts,
			initActive: false,
		})
	}

	protected get ctx(): C {
		return pluginPartStateOf(this).ctx as C
	}

	protected get parent(): Parent {
		return pluginPartStateOf(this).parent as Parent
	}

	protected get parts(): PluginParts<this> {
		return pluginPartStateOf(this).parts
	}

	protected get plugins(): OptionalPluginBindings {
		const state = pluginPartStateOf(this)
		return (state.optional ??= new OptionalPluginBindings(
			state.ctx,
			() => state.initActive,
			state.path,
		))
	}

	protected get configs(): PluginConfigs {
		const state = pluginPartStateOf(this)
		return (state.configs ??= createPluginConfigs(state.ctx))
	}

	protected init?(_signal: AbortSignal): PluginCleanup | Promise<PluginCleanup>
}

async function startPluginPart(part: PluginPart<any, any>, signal: AbortSignal): Promise<void> {
	const state = pluginPartStateOf(part)
	const init = (
		part as unknown as { init?: (signal: AbortSignal) => PluginCleanup | Promise<PluginCleanup> }
	).init
	if (typeof init !== 'function') return
	state.initActive = true
	openPluginInit(state.ctx)
	try {
		try {
			await adoptPartCleanup(state.ctx.effects, await init.call(part, signal))
		} catch (error) {
			if (error instanceof PluginPartInitError) throw error
			throw new PluginPartInitError(state.path, error)
		}
	} finally {
		closePluginInit(state.ctx)
		state.initActive = false
	}
}

export function createRootPluginParts(
	plugin: BasePlugin,
	ctx: Context,
	definitions: PluginPartDefinitionTree,
	resolveRequirement: PluginRequirementResolver,
	partContexts: Set<Context>,
): PluginPartsRuntime<BasePlugin> {
	return new PluginPartsRuntime(
		plugin,
		ctx,
		EMPTY_PART_PATH,
		new Set([plugin.constructor]),
		definitions,
		resolveRequirement,
		partContexts,
	)
}

/** @internal Core test helper; deliberately not exported from a package entry point. */
export function pluginPartContextOf(part: PluginPart<any, any>): Context {
	return pluginPartStateOf(part).ctx
}

export function finalizePluginParts(host: PluginParts<BasePlugin>): void {
	;(host as PluginPartsRuntime<BasePlugin>).finalize()
}

export function startPluginParts(
	host: PluginParts<BasePlugin>,
	signal: AbortSignal,
): Promise<void> {
	return (host as PluginPartsRuntime<BasePlugin>).start(signal)
}

export type { PluginPartClass } from '../runtime/part-definition'
