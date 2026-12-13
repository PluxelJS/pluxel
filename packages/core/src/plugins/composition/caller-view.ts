import type { Context } from '../../context/Context'
import { createCallerContextView } from '../../context/context-factory'
import {
	admitConsumerInvocation,
	admitOwnerInvocation,
	assertConsumerInvocationOpen,
	assertOwnerInvocationOpen,
	releaseConsumerInvocation,
	releaseOwnerInvocation,
	type ConsumerInvocationAdmission,
	type OwnerInvocationAdmission,
} from '../../internal/owner-invocations'
import {
	BasePlugin,
	getPluginGenerationCallerSurface,
	getPluginGenerationContext,
	registerPluginGenerationFacade,
	unregisterPluginGenerationFacade,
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
	callerContext?: Context
	readonly consumer: Context
	readonly descriptors: PropertyDescriptorResolver
	readonly methods: Map<PropertyKey, MethodCacheEntry>
	attachment?: Attachment<T>
	callPrototype?: object
}

type CallFacadeState<T extends BasePlugin> = {
	readonly kind: 'call'
	readonly stable: StableFacadeState<T>
	readonly facade: T
	readonly admission: OwnerInvocationAdmission
	readonly consumerAdmission: ConsumerInvocationAdmission
	active: boolean
}

type FacadeState<T extends BasePlugin = BasePlugin> = StableFacadeState<T> | CallFacadeState<T>

// Retained receivers and cached methods must reach the provider only through this one link.
type Attachment<T extends BasePlugin> = {
	readonly kind: 'attachment'
	current?: { stable: StableFacadeState<T>; sources: WeakMap<Function, Function> }
}

const viewsByConsumer = new WeakMap<Context, WeakMap<BasePlugin, BasePlugin>>()
const facadeStates = new WeakMap<BasePlugin, FacadeState | Attachment<BasePlugin>>()

function retainProviderAdmission<T>(provider: Context, value: T): T {
	if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
		assertOwnerInvocationOpen(provider)
		return value
	}

	const admission = admitOwnerInvocation(provider)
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

	find(property: PropertyKey): PropertyDescriptorEntry | undefined {
		const ownDescriptor = Reflect.getOwnPropertyDescriptor(this.target, property)
		if (ownDescriptor) return { owner: this.target, descriptor: ownDescriptor }
		if (this.prototypeEntries.has(property)) return this.prototypeEntries.get(property)

		let current = Reflect.getPrototypeOf(this.target)
		while (current) {
			const descriptor = Reflect.getOwnPropertyDescriptor(current, property)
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
}

function rejectUnsupportedCallableProperty(property: PropertyKey): never {
	throw new TypeError(
		`[pluxel/core] plugin_caller_view_callable_field_unsupported: Plugin dependency callable ${String(property)} must be a prototype method; function-valued instance fields and accessor results cannot preserve caller identity`,
	)
}

function assertSupportedCallableProperty(
	target: object,
	property: PropertyKey,
	entry: PropertyDescriptorEntry | undefined,
	value: unknown,
): void {
	if (typeof value !== 'function') return
	if (!entry || entry.owner === target || !('value' in entry.descriptor)) {
		rejectUnsupportedCallableProperty(property)
	}
}

function writeProviderProperty<T extends BasePlugin>(
	target: T,
	accessorReceiver: T,
	descriptors: PropertyDescriptorResolver,
	property: PropertyKey,
	value: unknown,
): boolean {
	const descriptor = descriptors.find(property)?.descriptor
	if (descriptor && !('value' in descriptor)) {
		if (!descriptor.set) return false
		Reflect.apply(descriptor.set, accessorReceiver, [value])
		return true
	}
	return Reflect.set(target, property, value, target)
}

function writeAdmittedProviderProperty<T extends BasePlugin>(
	providerContext: Context,
	target: T,
	accessorReceiver: T,
	descriptors: PropertyDescriptorResolver,
	property: PropertyKey,
	value: unknown,
): boolean {
	const admission = admitOwnerInvocation(providerContext)
	try {
		return writeProviderProperty(target, accessorReceiver, descriptors, property, value)
	} finally {
		releaseOwnerInvocation(admission)
	}
}

function readProviderProperty<T extends BasePlugin>(
	receiver: T,
	entry: PropertyDescriptorEntry | undefined,
): unknown {
	if (!entry) return undefined
	const descriptor = entry.descriptor
	if ('value' in descriptor) return descriptor.value
	return descriptor.get ? Reflect.apply(descriptor.get, receiver, []) : undefined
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
		const receiver = facadeStates.get(this)
		if (receiver?.kind === 'call' && receiver.active && receiver.stable === stable)
			return Reflect.apply(method, this, args)
		return invokeProviderMethod(stable, method, args)
	}
	requireAttachment(attachment).sources.set(bound, source)
	return bound
}

function requireFacadeState<T extends BasePlugin>(facade: T): FacadeState<T> {
	const state = facadeStates.get(facade) as FacadeState<T> | Attachment<T> | undefined
	if (!state) throw new TypeError('[pluxel/core] Invalid Plugin caller facade')
	return state.kind === 'attachment' ? requireAttachment(state).stable : state
}

function readFacadeProperty<T extends BasePlugin>(
	state: FacadeState<T>,
	property: PropertyKey,
): unknown {
	if (state.kind === 'call' && !state.active) {
		return readFacadeProperty(state.stable, property)
	}
	const stable = state.kind === 'stable' ? state : state.stable
	if (state.kind === 'stable') assertConsumerInvocationOpen(stable.consumer)
	if (property === 'ctx') {
		if (state.kind === 'stable') assertOwnerInvocationOpen(stable.providerContext)
		return (stable.callerContext ??= createCallerContext(stable.providerContext, stable.consumer))
	}

	const entry = stable.descriptors.find(property)
	const descriptor = entry?.descriptor
	let rawValue: unknown
	if (state.kind === 'call') {
		rawValue = readProviderProperty(state.facade, entry)
	} else if (descriptor && !('value' in descriptor) && descriptor.get) {
		rawValue = invokeProviderMethod(stable, descriptor.get, [])
	} else if (descriptor && 'value' in descriptor && typeof descriptor.value === 'function') {
		assertOwnerInvocationOpen(stable.providerContext)
		rawValue = descriptor.value
	} else {
		rawValue = retainProviderAdmission(
			stable.providerContext,
			readProviderProperty(stable.facade, entry),
		)
	}
	assertSupportedCallableProperty(stable.target, property, entry, rawValue)
	const value = bindCallerCapability(rawValue, stable.consumer)
	if (typeof value !== 'function' || (state.kind === 'call' && !stable.attachment)) return value
	const cached = stable.methods.get(property)
	if (cached?.source === value) return cached.bound
	const bound = stable.attachment
		? bindAttachmentMethod(stable.attachment, value)
		: (...args: unknown[]) => invokeProviderMethod(stable, value, args)
	stable.methods.set(property, { source: value, bound })
	return bound
}

function writeFacadeProperty<T extends BasePlugin>(
	state: FacadeState<T>,
	property: PropertyKey,
	value: unknown,
): boolean {
	if (state.kind === 'call' && !state.active) {
		return writeFacadeProperty(state.stable, property, value)
	}
	assertMutableAuthorField(property)
	const stable = state.kind === 'stable' ? state : state.stable
	if (state.kind === 'stable') assertConsumerInvocationOpen(stable.consumer)
	const descriptor = stable.descriptors.find(property)?.descriptor
	if (descriptor && !('value' in descriptor) && descriptor.set) {
		if (state.kind === 'stable') invokeProviderMethod(stable, descriptor.set, [value])
		else Reflect.apply(descriptor.set, state.facade, [value])
		return true
	}
	return state.kind === 'stable'
		? writeAdmittedProviderProperty(
				stable.providerContext,
				stable.target,
				stable.facade,
				stable.descriptors,
				property,
				value,
			)
		: writeProviderProperty(stable.target, state.facade, stable.descriptors, property, value)
}

function projectedDescriptor<T extends BasePlugin>(
	property: PropertyKey,
	enumerable: boolean,
): PropertyDescriptor {
	return {
		get(this: T) {
			return readFacadeProperty(requireFacadeState(this), property)
		},
		set(this: T, value: unknown) {
			if (!writeFacadeProperty(requireFacadeState(this), property, value)) {
				throw new TypeError(`[pluxel/core] Plugin caller property ${String(property)} is read-only`)
			}
		},
		enumerable,
		configurable: false,
	}
}

function compileFacadeShape<T extends BasePlugin>(
	prototype: object,
	descriptors: PropertyDescriptorResolver,
	properties: readonly PropertyKey[],
): T {
	const facade = Object.create(prototype) as T
	for (const property of properties) {
		const enumerable = descriptors.find(property)?.descriptor.enumerable ?? false
		Object.defineProperty(facade, property, projectedDescriptor<T>(property, enumerable))
	}
	return Object.preventExtensions(facade)
}

function finishCall<T extends BasePlugin>(state: CallFacadeState<T>): void {
	if (!state.active) return
	state.active = false
	if (state.stable.attachment) {
		// An escaped method receiver now delegates to the same revocable view.
		facadeStates.set(state.facade, state.stable.attachment)
		unregisterPluginGenerationFacade(state.facade)
	}
	try {
		releaseOwnerInvocation(state.admission)
	} finally {
		releaseConsumerInvocation(state.consumerAdmission)
	}
}

async function settleProviderInvocation<T extends BasePlugin>(
	result: PromiseLike<unknown>,
	state: CallFacadeState<T>,
): Promise<unknown> {
	try {
		const value = await result
		return value === state.facade ? state.stable.facade : value
	} finally {
		finishCall(state)
	}
}

/** Invoke one method with a fresh, ordinary receiver covered by one owner admission lease. */
function invokeProviderMethod<T extends BasePlugin>(
	stable: StableFacadeState<T>,
	method: Function,
	args: readonly unknown[],
): unknown {
	const consumerAdmission = admitConsumerInvocation(stable.consumer)
	let admission: OwnerInvocationAdmission
	try {
		admission = admitOwnerInvocation(stable.providerContext)
	} catch (error) {
		releaseConsumerInvocation(consumerAdmission)
		throw error
	}
	// Only method calls need a receiver prototype. Reuse the stable view's captured descriptors.
	const prototype = (stable.callPrototype ??= Object.preventExtensions(
		Object.create(
			Object.getPrototypeOf(stable.facade),
			Object.getOwnPropertyDescriptors(stable.facade),
		),
	))
	const facade = Object.create(prototype) as T
	const state: CallFacadeState<T> = {
		kind: 'call',
		stable,
		facade,
		admission,
		consumerAdmission,
		active: true,
	}
	facadeStates.set(facade, state)
	registerPluginGenerationFacade(facade, stable.target)
	Object.preventExtensions(facade)

	try {
		const result = Reflect.apply(method, facade, args)
		if (
			result &&
			(typeof result === 'object' || typeof result === 'function') &&
			typeof (result as { then?: unknown }).then === 'function'
		) {
			return settleProviderInvocation(Promise.resolve(result), state)
		}
		finishCall(state)
		return result === facade ? stable.facade : result
	} catch (error) {
		finishCall(state)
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
	facadeStates.set(stable.facade, stable)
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
	const stable = createStableFacade(provider, consumer, prototype.proxy)
	const attachment: Attachment<BasePlugin> = {
		kind: 'attachment',
		current: { stable, sources: new WeakMap() },
	}
	stable.attachment = attachment
	facadeStates.set(stable.facade, attachment)
	return {
		provider: stable.facade,
		revoke() {
			attachment.current = undefined
			unregisterPluginGenerationFacade(stable.facade)
			prototype.revoke()
		},
	}
}

function createStableFacade<T extends BasePlugin>(
	provider: T,
	consumer: Context,
	prototype: object,
): StableFacadeState<T> {
	const providerContext = getPluginGenerationContext(provider)
	const descriptors = new PropertyDescriptorResolver(provider)
	const facade = compileFacadeShape<T>(
		prototype,
		descriptors,
		getPluginGenerationCallerSurface(provider),
	)
	registerPluginGenerationFacade(facade, provider)
	return {
		kind: 'stable',
		target: provider,
		facade,
		providerContext,
		consumer,
		descriptors,
		methods: new Map(),
	}
}
