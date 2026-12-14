import type { Context } from '../../context/Context'
import { createCallerContextView } from '../../context/context-factory'
import { contextState, type ContextState } from '../../context/context-state'
import {
	admitConsumerState,
	admitOwnerState,
	assertConsumerInvocationOpen,
	assertConsumerStateOpen,
	assertOwnerStateOpen,
	releaseConsumerInvocation,
	releaseOwnerInvocation,
	type ConsumerInvocationAdmission,
	type OwnerInvocationAdmission,
} from '../../internal/owner-invocations'
import {
	BasePlugin,
	getPluginGenerationCallerSurface,
	getPluginGenerationContext,
	setPluginGenerationFacadeResolver,
} from './BasePlugin'
import { CALLER_CONTEXT_BIND } from './symbols'
import { inheritPinnedPluginInfo } from './context-projection'

type BoundCapability = {
	[CALLER_CONTEXT_BIND]?: (caller: Context) => unknown
}

type MethodCacheEntry = {
	readonly source: Function
	readonly bound: (...args: unknown[]) => unknown
}

type PropertyDescriptorEntry = {
	readonly owner: object
	readonly descriptor: PropertyDescriptor
}

type StableFacadeState<T extends BasePlugin> = {
	readonly kind: 'stable'
	readonly target: T
	readonly facade: T
	readonly providerContext: Context
	readonly ownerState: ContextState
	callerContext?: Context
	readonly consumer: Context
	readonly consumerState: ContextState
	readonly descriptors: PropertyDescriptorResolver
	readonly methods: Map<PropertyKey, MethodCacheEntry>
	attachment?: Attachment<T>
	callReceiverCtor?: new () => T
}

// Retained receivers and cached methods must reach the provider only through this one link.
type Attachment<T extends BasePlugin> = {
	readonly kind: 'attachment'
	current?: { stable: StableFacadeState<T>; sources: WeakMap<Function, Function> }
}

type FacadeSlotValue<T extends BasePlugin = BasePlugin> = StableFacadeState<T> | Attachment<T>

const EMPTY_ARGS: readonly unknown[] = []
const viewsByConsumer = new WeakMap<Context, WeakMap<BasePlugin, BasePlugin>>()

class FacadeTarget {
	constructor(target: object) {
		return target
	}
}

/**
 * Stamps reflection-invisible private slots directly onto stable and per-call facades,
 * avoiding per-call WeakMap insertions and ephemeron GC churn.
 */
class FacadeSlot extends FacadeTarget {
	#slot: FacadeSlotValue
	#active: boolean

	constructor(target: object, slot: FacadeSlotValue, active: boolean) {
		super(target)
		this.#slot = slot
		this.#active = active
	}

	static attach<T extends object>(target: T, slot: FacadeSlotValue, active: boolean): T {
		return new FacadeSlot(target, slot, active) as unknown as T
	}

	static requireSlot<T extends BasePlugin>(obj: T): FacadeSlotValue<T> {
		if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || !(#slot in obj)) {
			throw new TypeError('[pluxel/core] Invalid Plugin caller facade')
		}
		return (obj as unknown as FacadeSlot).#slot as FacadeSlotValue<T>
	}

	static isActive(obj: object): boolean {
		return (obj as FacadeSlot).#active
	}

	static isActiveCallFor<T extends BasePlugin>(
		obj: unknown,
		stable: StableFacadeState<T>,
	): boolean {
		if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return false
		return #slot in obj && (obj as FacadeSlot).#active && (obj as FacadeSlot).#slot === stable
	}

	static deactivate<T extends BasePlugin>(obj: T, attachment?: Attachment<T>): boolean {
		const slotObj = obj as unknown as FacadeSlot
		if (!slotObj.#active) return false
		slotObj.#active = false
		if (attachment) slotObj.#slot = attachment as Attachment<BasePlugin>
		return true
	}

	static resolveGenerationTarget(obj: BasePlugin): BasePlugin | undefined {
		if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || !(#slot in obj)) {
			return undefined
		}
		const slot = (obj as unknown as FacadeSlot).#slot
		if (slot.kind === 'stable') return slot.target
		const current = slot.current
		return current && obj === current.stable.facade ? current.stable.target : undefined
	}
}

let facadeResolverInstalled = false

function ensureFacadeResolverInstalled(): void {
	if (facadeResolverInstalled) return
	facadeResolverInstalled = true
	setPluginGenerationFacadeResolver((facade) => FacadeSlot.resolveGenerationTarget(facade))
}

function retainProviderAdmissionState<T>(ownerState: ContextState, value: T): T {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
		assertOwnerStateOpen(ownerState)
		return value
	}

	const admission = admitOwnerState(ownerState)
	try {
		if (typeof (value as { then?: unknown }).then === 'function') {
			return Promise.resolve(value).finally(() => releaseOwnerInvocation(admission)) as T
		}
		releaseOwnerInvocation(admission)
		return value
	} catch (error) {
		releaseOwnerInvocation(admission)
		throw error
	}
}

function createCallerContext(provider: Context, consumer: Context): Context {
	const view = createCallerContextView(provider, consumer)
	inheritPinnedPluginInfo(view, provider)
	Object.preventExtensions(view)
	return view
}

function bindCallerCapability(value: unknown, consumer: Context): unknown {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) return value
	const bind = (value as BoundCapability)[CALLER_CONTEXT_BIND]
	return typeof bind === 'function' ? bind.call(value, consumer) : value
}

function assertMutableAuthorField(property: PropertyKey): void {
	if (property === 'ctx' || typeof property === 'symbol') {
		throw new TypeError('[pluxel/core] Plugin caller internal state is read-only')
	}
}

class PropertyDescriptorResolver {
	private readonly prototypeEntries = new Map<PropertyKey, PropertyDescriptorEntry | undefined>()

	constructor(private readonly target: object) {}

	findPrototype(property: PropertyKey): PropertyDescriptorEntry | undefined {
		if (this.prototypeEntries.has(property)) return this.prototypeEntries.get(property)

		let current = Reflect.getPrototypeOf(this.target)
		while (current) {
			const descriptor = Object.getOwnPropertyDescriptor(current, property)
			if (descriptor) {
				const entry = { owner: current, descriptor }
				this.prototypeEntries.set(property, entry)
				return entry
			}
			current = Reflect.getPrototypeOf(current)
		}
		this.prototypeEntries.set(property, undefined)
		return undefined
	}

	find(property: PropertyKey): PropertyDescriptorEntry | undefined {
		const ownDescriptor = Object.getOwnPropertyDescriptor(this.target, property)
		if (ownDescriptor) return { owner: this.target, descriptor: ownDescriptor }
		return this.findPrototype(property)
	}
}

function rejectUnsupportedCallableProperty(property: PropertyKey): never {
	throw new TypeError(
		`[pluxel/core] plugin_caller_view_callable_field_unsupported: Plugin dependency callable ${String(property)} must be a prototype method; function-valued instance fields and accessor results cannot preserve caller identity`,
	)
}

function assertSupportedCallableProperty(
	isOwn: boolean,
	property: PropertyKey,
	descriptor: PropertyDescriptor | undefined,
	value: unknown,
): void {
	if (typeof value !== 'function') return
	if (!descriptor || isOwn || !('value' in descriptor)) {
		rejectUnsupportedCallableProperty(property)
	}
}

function writeProviderProperty<T extends BasePlugin>(
	target: T,
	accessorReceiver: T,
	descriptor: PropertyDescriptor | undefined,
	property: PropertyKey,
	value: unknown,
): boolean {
	if (descriptor && !('value' in descriptor)) {
		if (!descriptor.set) return false
		Reflect.apply(descriptor.set, accessorReceiver, [value])
		return true
	}
	return Reflect.set(target, property, value, target)
}

function readDescriptorValue<T extends BasePlugin>(
	receiver: T,
	descriptor: PropertyDescriptor | undefined,
): unknown {
	if (!descriptor) return undefined
	if ('value' in descriptor) return descriptor.value
	return descriptor.get ? descriptor.get.call(receiver) : undefined
}

function requireAttachment<T extends BasePlugin>(attachment: Attachment<T>) {
	if (!attachment.current) throw new Error('Plugin owner stopped')
	return attachment.current
}

function bindAttachmentMethod<T extends BasePlugin>(attachment: Attachment<T>, source: Function) {
	// A caller-bound capability can return another method on the next property read.
	function bound(this: T, ...args: unknown[]) {
		const { stable, sources } = requireAttachment(attachment)
		const method = sources.get(bound)!
		// Nested this.method() shares the active receiver and its admission, even during drain.
		if (FacadeSlot.isActiveCallFor(this, stable)) return Reflect.apply(method, this, args)
		return invokeProviderMethod(stable, method, args)
	}
	requireAttachment(attachment).sources.set(bound, source)
	return bound
}

function bindStableMethod<T extends BasePlugin>(
	stable: StableFacadeState<T>,
	method: Function,
): (...args: unknown[]) => unknown {
	if (stable.attachment) return bindAttachmentMethod(stable.attachment, method)
	return function () {
		if (arguments.length === 0) return invokeProviderMethod(stable, method, EMPTY_ARGS)
		const args: unknown[] = []
		for (let i = 0; i < arguments.length; i++) args.push(arguments[i])
		return invokeProviderMethod(stable, method, args)
	}
}

function cacheBoundMethod<T extends BasePlugin>(
	stable: StableFacadeState<T>,
	property: PropertyKey,
	value: Function,
): (...args: unknown[]) => unknown {
	const cached = stable.methods.get(property)
	if (cached?.source === value) return cached.bound
	const bound = bindStableMethod(stable, value)
	stable.methods.set(property, { source: value, bound })
	return bound
}

function readFacadeProperty<T extends BasePlugin>(
	receiver: T,
	slot: FacadeSlotValue<T>,
	property: PropertyKey,
): unknown {
	const stable = slot.kind === 'attachment' ? requireAttachment(slot).stable : slot
	const active = slot.kind === 'stable' && FacadeSlot.isActive(receiver)
	if (!active) assertConsumerStateOpen(stable.consumerState)
	if (property === 'ctx') {
		if (!active) assertOwnerStateOpen(stable.ownerState)
		return (stable.callerContext ??= createCallerContext(stable.providerContext, stable.consumer))
	}

	const ownDescriptor = Object.getOwnPropertyDescriptor(stable.target, property)
	const isOwn = ownDescriptor !== undefined
	const descriptor = ownDescriptor ?? stable.descriptors.findPrototype(property)?.descriptor
	let rawValue: unknown
	if (active) {
		rawValue = readDescriptorValue(receiver, descriptor)
	} else if (descriptor && !('value' in descriptor) && descriptor.get) {
		rawValue = invokeProviderMethod(stable, descriptor.get, EMPTY_ARGS)
	} else if (descriptor && 'value' in descriptor && typeof descriptor.value === 'function') {
		assertOwnerStateOpen(stable.ownerState)
		rawValue = descriptor.value
	} else {
		rawValue = retainProviderAdmissionState(
			stable.ownerState,
			readDescriptorValue(stable.facade, descriptor),
		)
	}
	assertSupportedCallableProperty(isOwn, property, descriptor, rawValue)
	const value = bindCallerCapability(rawValue, stable.consumer)
	if (typeof value !== 'function' || (active && !stable.attachment)) return value
	return cacheBoundMethod(stable, property, value)
}

function writeFacadeProperty<T extends BasePlugin>(
	receiver: T,
	slot: FacadeSlotValue<T>,
	property: PropertyKey,
	value: unknown,
): boolean {
	const stable = slot.kind === 'attachment' ? requireAttachment(slot).stable : slot
	const active = slot.kind === 'stable' && FacadeSlot.isActive(receiver)
	assertMutableAuthorField(property)
	if (!active) assertConsumerStateOpen(stable.consumerState)
	const descriptor =
		Object.getOwnPropertyDescriptor(stable.target, property) ??
		stable.descriptors.findPrototype(property)?.descriptor
	if (descriptor && !('value' in descriptor) && descriptor.set) {
		if (!active) invokeProviderMethod(stable, descriptor.set, [value])
		else Reflect.apply(descriptor.set, receiver, [value])
		return true
	}
	if (!active) {
		const admission = admitOwnerState(stable.ownerState)
		try {
			return writeProviderProperty(stable.target, stable.facade, descriptor, property, value)
		} finally {
			releaseOwnerInvocation(admission)
		}
	}
	return writeProviderProperty(stable.target, receiver, descriptor, property, value)
}

/**
 * Separate top-level factory so V8 never places `stable` or `provider` into the
 * closure context of descriptors on revocable attachment views.
 */
function createAttachmentDescriptor<T extends BasePlugin>(
	property: PropertyKey,
	enumerable: boolean,
): PropertyDescriptor {
	return {
		get(this: T) {
			return readFacadeProperty(this, FacadeSlot.requireSlot(this), property)
		},
		set(this: T, value: unknown) {
			if (!writeFacadeProperty(this, FacadeSlot.requireSlot(this), property, value)) {
				throw new TypeError(`[pluxel/core] Plugin caller property ${String(property)} is read-only`)
			}
		},
		enumerable,
		configurable: false,
	}
}

function projectedDescriptor<T extends BasePlugin>(
	stable: StableFacadeState<T>,
	property: PropertyKey,
	initialEntry: PropertyDescriptorEntry | undefined,
): PropertyDescriptor {
	const enumerable = initialEntry?.descriptor.enumerable ?? false
	if (stable.attachment) {
		return createAttachmentDescriptor<T>(property, enumerable)
	}
	const set = function (this: T, value: unknown) {
		if (!writeFacadeProperty(this, FacadeSlot.requireSlot(this), property, value)) {
			throw new TypeError(`[pluxel/core] Plugin caller property ${String(property)} is read-only`)
		}
	}

	if (property === 'ctx') {
		return {
			get(this: T) {
				const slot = FacadeSlot.requireSlot(this)
				if (slot === stable) {
					if (!FacadeSlot.isActive(this)) {
						assertConsumerStateOpen(stable.consumerState)
						assertOwnerStateOpen(stable.ownerState)
					}
					return (stable.callerContext ??= createCallerContext(
						stable.providerContext,
						stable.consumer,
					))
				}
				return readFacadeProperty(this, slot, 'ctx')
			},
			set,
			enumerable,
			configurable: false,
		}
	}

	const initialDescriptor = initialEntry?.descriptor
	if (
		initialEntry &&
		initialEntry.owner !== stable.target &&
		initialDescriptor &&
		'value' in initialDescriptor &&
		typeof initialDescriptor.value === 'function'
	) {
		const protoFn = initialDescriptor.value as Function
		let cachedBound: ((...args: unknown[]) => unknown) | undefined
		return {
			get(this: T) {
				const slot = FacadeSlot.requireSlot(this)
				if (
					slot === stable &&
					!Object.hasOwn(stable.target, property) &&
					(protoFn as BoundCapability)[CALLER_CONTEXT_BIND] === undefined
				) {
					if (FacadeSlot.isActive(this)) {
						if (!stable.attachment) return protoFn
						return readFacadeProperty(this, slot, property)
					}
					assertConsumerStateOpen(stable.consumerState)
					assertOwnerStateOpen(stable.ownerState)
					if (cachedBound !== undefined) return cachedBound
					return (cachedBound = cacheBoundMethod(stable, property, protoFn))
				}
				return readFacadeProperty(this, slot, property)
			},
			set,
			enumerable,
			configurable: false,
		}
	}

	if (
		initialEntry &&
		initialEntry.owner !== stable.target &&
		initialDescriptor &&
		!('value' in initialDescriptor) &&
		initialDescriptor.get
	) {
		const protoGet = initialDescriptor.get
		return {
			get(this: T) {
				const slot = FacadeSlot.requireSlot(this)
				if (slot === stable && !Object.hasOwn(stable.target, property)) {
					const active = FacadeSlot.isActive(this)
					let rawValue: unknown
					if (active) {
						rawValue = protoGet.call(this)
					} else {
						assertConsumerStateOpen(stable.consumerState)
						rawValue = invokeProviderMethod(stable, protoGet, EMPTY_ARGS)
					}
					if (typeof rawValue === 'function') rejectUnsupportedCallableProperty(property)
					const value = bindCallerCapability(rawValue, stable.consumer)
					if (typeof value !== 'function' || (active && !stable.attachment)) return value
					return cacheBoundMethod(stable, property, value)
				}
				return readFacadeProperty(this, slot, property)
			},
			set,
			enumerable,
			configurable: false,
		}
	}

	if (
		initialEntry &&
		initialEntry.owner === stable.target &&
		initialDescriptor &&
		'value' in initialDescriptor
	) {
		return {
			get(this: T) {
				const slot = FacadeSlot.requireSlot(this)
				if (slot === stable) {
					const active = FacadeSlot.isActive(this)
					if (!active) assertConsumerStateOpen(stable.consumerState)
					const ownDescriptor = Object.getOwnPropertyDescriptor(stable.target, property)
					if (ownDescriptor && 'value' in ownDescriptor) {
						const rawValue = ownDescriptor.value
						if (typeof rawValue === 'function') rejectUnsupportedCallableProperty(property)
						if (!rawValue || typeof rawValue !== 'object') {
							if (!active) assertOwnerStateOpen(stable.ownerState)
							return rawValue
						}
						const admitted = active
							? rawValue
							: retainProviderAdmissionState(stable.ownerState, rawValue)
						const value = bindCallerCapability(admitted, stable.consumer)
						if (typeof value !== 'function' || (active && !stable.attachment)) return value
						return cacheBoundMethod(stable, property, value)
					}
				}
				return readFacadeProperty(this, slot, property)
			},
			set,
			enumerable,
			configurable: false,
		}
	}

	return {
		get(this: T) {
			return readFacadeProperty(this, FacadeSlot.requireSlot(this), property)
		},
		set,
		enumerable,
		configurable: false,
	}
}

function finishCall<T extends BasePlugin>(
	facade: T,
	stable: StableFacadeState<T>,
	admission: OwnerInvocationAdmission,
	consumerAdmission: ConsumerInvocationAdmission,
): void {
	if (!FacadeSlot.deactivate(facade, stable.attachment)) return
	try {
		releaseOwnerInvocation(admission)
	} finally {
		releaseConsumerInvocation(consumerAdmission)
	}
}

async function settleProviderInvocation<T extends BasePlugin>(
	result: PromiseLike<unknown>,
	facade: T,
	stable: StableFacadeState<T>,
	admission: OwnerInvocationAdmission,
	consumerAdmission: ConsumerInvocationAdmission,
): Promise<unknown> {
	try {
		const value = await result
		return value === facade ? stable.facade : value
	} finally {
		finishCall(facade, stable, admission, consumerAdmission)
	}
}

function getCallReceiverCtor<T extends BasePlugin>(stable: StableFacadeState<T>): new () => T {
	let Ctor = stable.callReceiverCtor
	if (!Ctor) {
		const prototype = Object.preventExtensions(
			Object.create(
				Object.getPrototypeOf(stable.facade),
				Object.getOwnPropertyDescriptors(stable.facade),
			),
		)
		const CallReceiver = function (this: T) {} as unknown as new () => T
		CallReceiver.prototype = prototype
		stable.callReceiverCtor = Ctor = CallReceiver
	}
	return Ctor
}

/** Invoke one method with a fresh, ordinary receiver covered by one owner admission lease. */
function invokeProviderMethod<T extends BasePlugin>(
	stable: StableFacadeState<T>,
	method: Function,
	args: readonly unknown[],
): unknown {
	const consumerAdmission = admitConsumerState(stable.consumerState)
	let admission: OwnerInvocationAdmission
	try {
		admission = admitOwnerState(stable.ownerState)
	} catch (error) {
		releaseConsumerInvocation(consumerAdmission)
		throw error
	}
	const CallReceiver = stable.callReceiverCtor ?? getCallReceiverCtor(stable)
	const facade = FacadeSlot.attach(
		new CallReceiver(),
		stable as StableFacadeState<BasePlugin>,
		true,
	)
	Object.preventExtensions(facade)

	try {
		const result = args.length === 0 ? method.call(facade) : Reflect.apply(method, facade, args)
		if (
			result &&
			(typeof result === 'object' || typeof result === 'function') &&
			typeof (result as { then?: unknown }).then === 'function'
		) {
			return settleProviderInvocation(
				Promise.resolve(result),
				facade,
				stable,
				admission,
				consumerAdmission,
			)
		}
		finishCall(facade, stable, admission, consumerAdmission)
		return result === facade ? stable.facade : result
	} catch (error) {
		finishCall(facade, stable, admission, consumerAdmission)
		throw error
	}
}

/**
 * @internal Live, proxy-free facade for one consumer-generation -> provider-generation edge.
 * The provider's construction-time public shape is compiled once into ordinary accessors.
 */
export function createCallerGenerationView<T extends BasePlugin>(
	provider: T,
	consumer: Context,
): T {
	assertConsumerInvocationOpen(consumer)
	let byProvider = viewsByConsumer.get(consumer)
	if (!byProvider) {
		byProvider = new WeakMap()
		viewsByConsumer.set(consumer, byProvider)
	}
	const cached = byProvider.get(provider)
	if (cached) return cached as T

	const stable = createStableFacade(provider, consumer, Object.getPrototypeOf(provider))
	byProvider.set(provider, stable.facade)
	return stable.facade
}

export function createAttachmentGenerationView(
	provider: BasePlugin,
	consumer: Context,
): { provider: BasePlugin; revoke(): void } {
	assertConsumerInvocationOpen(consumer)
	// Non-extensible views cannot change prototype. Only the inherited link is revocable,
	// keeping instanceof and constructor intact while projected reads remain ordinary accessors.
	const prototype = Proxy.revocable(
		Object.preventExtensions(Object.create(Object.getPrototypeOf(provider))),
		{},
	)
	const attachment: Attachment<BasePlugin> = {
		kind: 'attachment',
		current: undefined,
	}
	const stable = createStableFacade(provider, consumer, prototype.proxy, attachment)
	attachment.current = { stable, sources: new WeakMap() }
	return {
		provider: stable.facade,
		revoke() {
			attachment.current = undefined
			prototype.revoke()
		},
	}
}

function createStableFacade<T extends BasePlugin>(
	provider: T,
	consumer: Context,
	prototype: object,
	attachment?: Attachment<T>,
): StableFacadeState<T> {
	ensureFacadeResolverInstalled()
	const providerContext = getPluginGenerationContext(provider)
	const descriptors = new PropertyDescriptorResolver(provider)
	const facade = Object.create(prototype) as T
	const stable: StableFacadeState<T> = {
		kind: 'stable',
		target: provider,
		facade,
		providerContext,
		ownerState: contextState(providerContext),
		consumer,
		consumerState: contextState(consumer),
		descriptors,
		methods: new Map(),
		attachment,
	}
	for (const property of getPluginGenerationCallerSurface(provider)) {
		Object.defineProperty(
			facade,
			property,
			projectedDescriptor(stable, property, descriptors.find(property)),
		)
	}
	FacadeSlot.attach(facade, (attachment ?? stable) as FacadeSlotValue, false)
	Object.preventExtensions(facade)
	return stable
}
