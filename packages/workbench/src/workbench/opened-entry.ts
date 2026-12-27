import type { RpcStub, RpcTarget } from 'capnweb'
import type { WorkbenchContentPlan } from '@pluxel/core/internal'
import type { ReadonlyStore } from '@pluxel/core/store'
import type {
	WorkbenchContentDataOutcome,
	WorkbenchContentLoadOutcome,
	WorkbenchContentObserver,
	WorkbenchContentPresentation,
	WorkbenchContentRef,
	WorkbenchContentRoot,
	WorkbenchContentRunOutcome,
	WorkbenchFederatedViewRef,
} from './client-protocol.ts'
import {
	parseWorkbenchContentDataOutcome,
	parseWorkbenchContentLoadOutcome,
	parseWorkbenchContentRunOutcome,
} from './client-validation.ts'
import type { WorkbenchDescriptorApi, WorkbenchDescriptorState } from './definition.ts'
import type { WorkbenchPortableValue, WorkbenchSnapshot } from './portable-value.ts'

const openedViewStates = new WeakMap<WorkbenchOpenedViewHandle, WorkbenchOpenedFederatedState>()
const openedContentStates = new WeakMap<WorkbenchOpenedContentHandle, WorkbenchOpenedContentState>()
let createViewHandle!: (state: WorkbenchOpenedFederatedState) => WorkbenchOpenedViewHandle
let createContentHandle!: (state: WorkbenchOpenedContentState) => WorkbenchOpenedContentHandle

type DisposableValue = Readonly<{ [Symbol.dispose](): void }>

type OpenedLocalValue = Readonly<{
	kind: 'local'
	api?: RpcStub<RpcTarget>
	store?: ReadonlyStore<WorkbenchPortableValue>
	params: Readonly<Record<string, string>>
	federatedViewRef: WorkbenchFederatedViewRef
}>

type OpenedAttachmentValue = Readonly<{
	kind: 'attachment'
	provider: RpcStub<RpcTarget>
	consumer?: RpcStub<RpcTarget>
	params: Readonly<Record<string, string>>
	federatedViewRef: WorkbenchFederatedViewRef
}>

type OpenedContentBase = Readonly<{
	kind: 'content'
	params: Readonly<Record<string, string>>
	contentRef: WorkbenchContentRef
	plan: WorkbenchContentPlan
}>

type OpenedContentValue = OpenedContentBase &
	(
		| Readonly<{ mode: 'static' }>
		| Readonly<{
				mode: 'interactive'
				presentation: WorkbenchContentPresentation
				root: RpcStub<WorkbenchContentRoot>
		  }>
	)

export type WorkbenchOpenedFederatedClientValue = OpenedLocalValue | OpenedAttachmentValue
export type WorkbenchOpenedClientValue = WorkbenchOpenedFederatedClientValue | OpenedContentValue

/** @internal Shared only by the public client constructor and generated Bridge ABI. */
export type WorkbenchOpenedState = {
	active: boolean
	result: DisposableValue
	value: WorkbenchOpenedClientValue
}

type WorkbenchOpenedFederatedState = WorkbenchOpenedState & {
	value: WorkbenchOpenedFederatedClientValue
	lifetime: AbortController
}

type ViewStub<Api> = 0 extends 1 & Api ? any : Api extends RpcTarget ? RpcStub<Api> : never

// Factor State and Api into a separate generic alias so deferred checks on generic descriptors
// do not eagerly substitute WorkbenchDescriptorApi<D>'s RpcTarget constraint into capnweb's
// recursive RpcStub<T> conditional types (which otherwise blows past TypeScript 7.1's 5M limit).
type WorkbenchViewClientContextFor<State, Api> = [State] extends [never]
	? Readonly<{ api: ViewStub<Api> }>
	: [Api] extends [never]
		? Readonly<{ store: ReadonlyStore<WorkbenchSnapshot<State>> }>
		: Readonly<{
				store: ReadonlyStore<WorkbenchSnapshot<State>>
				api: ViewStub<Api>
			}>

/** @internal The same typed reads and commands are available to React and local test opens. */
export type WorkbenchViewClientContext<Descriptor> = WorkbenchViewClientContextFor<
	WorkbenchDescriptorState<Descriptor>,
	WorkbenchDescriptorApi<Descriptor>
>

type WorkbenchOpenedContentState = WorkbenchOpenedState & {
	value: OpenedContentValue
}

/**
 * Owns exactly one successful Cap'n Web `openEntry()` result.
 *
 * Consumers must dispose the handle once, after the MF Bridge has been destroyed. Member stubs
 * are deliberately not exposed as separately-owned handles.
 */
export class WorkbenchOpenedViewHandle implements Disposable {
	readonly kind: WorkbenchOpenedFederatedClientValue['kind']
	readonly params: Readonly<Record<string, string>>
	readonly federatedViewRef: WorkbenchFederatedViewRef

	static {
		createViewHandle = (state) => new WorkbenchOpenedViewHandle(state)
	}

	private constructor(state: WorkbenchOpenedFederatedState) {
		this.kind = state.value.kind
		this.params = state.value.params
		this.federatedViewRef = state.value.federatedViewRef
		openedViewStates.set(this, state)
		Object.freeze(this)
	}

	get active(): boolean {
		return openedViewStates.get(this)!.active
	}

	[Symbol.dispose](): void {
		const state = openedViewStates.get(this)!
		if (!state.active) return
		state.active = false
		state.lifetime.abort()
		state.result[Symbol.dispose]()
	}
}

/** Owns one Workbench Content `openEntry()` result and encapsulates its interactive capability. */
export class WorkbenchOpenedContentHandle implements Disposable {
	readonly kind = 'content' as const
	readonly params: Readonly<Record<string, string>>
	readonly contentRef: WorkbenchContentRef
	readonly plan: WorkbenchContentPlan
	readonly mode: OpenedContentValue['mode']
	readonly presentation: WorkbenchContentPresentation | null

	static {
		createContentHandle = (state) => new WorkbenchOpenedContentHandle(state)
	}

	private constructor(state: WorkbenchOpenedContentState) {
		this.params = state.value.params
		this.contentRef = state.value.contentRef
		this.plan = state.value.plan
		this.mode = state.value.mode
		this.presentation = state.value.mode === 'interactive' ? state.value.presentation : null
		openedContentStates.set(this, state)
		Object.freeze(this)
	}

	get active(): boolean {
		return openedContentStates.get(this)!.active
	}

	async subscribe(observer: WorkbenchContentObserver): Promise<WorkbenchContentDataOutcome> {
		const root = this.#interactiveRoot()
		const outcome = await root.subscribeDto((value) =>
			observer(parseWorkbenchContentDataOutcome(value)),
		)
		return parseWorkbenchContentDataOutcome(outcome)
	}

	async load(): Promise<WorkbenchContentLoadOutcome> {
		return parseWorkbenchContentLoadOutcome(await this.#interactiveRoot().loadDto())
	}

	async run(actionKey: string, rawInput?: unknown): Promise<WorkbenchContentRunOutcome> {
		return parseWorkbenchContentRunOutcome(
			await this.#interactiveRoot().runDto(actionKey, rawInput),
		)
	}

	[Symbol.dispose](): void {
		const state = openedContentStates.get(this)!
		if (!state.active) return
		state.active = false
		state.result[Symbol.dispose]()
	}

	#interactiveRoot(): RpcStub<WorkbenchContentRoot> {
		const state = openedContentStates.get(this)!
		if (!state.active) throw new Error('[workbench/client] opened Content handle is closed')
		if (state.value.mode !== 'interactive') {
			throw new Error('[workbench/client] static Content has no interaction root')
		}
		return state.value.root
	}
}

export function createWorkbenchOpenedViewHandle(
	state: WorkbenchOpenedFederatedState,
): WorkbenchOpenedViewHandle {
	return createViewHandle(state)
}

/** @internal The state transport can end an already opened View. */
export function workbenchOpenedViewSignal(handle: WorkbenchOpenedViewHandle): AbortSignal {
	return openedViewStates.get(handle)!.lifetime.signal
}

export function bindWorkbenchOpenedViewOwner(
	handle: WorkbenchOpenedViewHandle,
	ownerSignal: AbortSignal,
): void {
	const { lifetime, value } = openedViewStates.get(handle)!
	const revoke = () => {
		lifetime.abort(ownerSignal.reason)
		// Normal teardown releases the RPC result after the facade. An independently
		// aborted owner also releases the newly attached state lease.
		if (value.kind === 'local' && value.store) queueMicrotask(() => handle[Symbol.dispose]())
	}
	if (ownerSignal.aborted) revoke()
	else ownerSignal.addEventListener('abort', revoke, { once: true, signal: lifetime.signal })
}

export function createWorkbenchOpenedContentHandle(
	state: WorkbenchOpenedContentState,
): WorkbenchOpenedContentHandle {
	return createContentHandle(state)
}

export function readWorkbenchOpenedViewHandle(
	handle: WorkbenchOpenedViewHandle,
): WorkbenchOpenedFederatedClientValue {
	if (!(handle instanceof WorkbenchOpenedViewHandle)) {
		throw new TypeError('[workbench/client] invalid opened View handle')
	}
	const state = openedViewStates.get(handle)!
	if (!state.active) throw new Error('[workbench/client] opened View handle is closed')
	return state.value
}

/** @internal Test/Shell integration may inspect the already-validated value without taking it. */
export function readWorkbenchOpenedContentHandle(
	handle: WorkbenchOpenedContentHandle,
): OpenedContentValue {
	if (!(handle instanceof WorkbenchOpenedContentHandle)) {
		throw new TypeError('[workbench/client] invalid opened Content handle')
	}
	const state = openedContentStates.get(handle)!
	if (!state.active) throw new Error('[workbench/client] opened Content handle is closed')
	return state.value
}
