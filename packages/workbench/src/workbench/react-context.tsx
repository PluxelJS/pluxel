import type { WorkbenchManagementOperations } from './management.ts'
import { createContext, useContext, type ReactElement, type ReactNode } from 'react'
import type { PluginNodeAddress } from '@pluxel/core'
import type { WorkbenchDeclarationIdentity } from '@pluxel/core/federation'
import type { RpcStub, RpcTarget } from 'capnweb'
import type { WorkbenchOpenedClientValue, WorkbenchOpenedViewHandle } from './client.ts'
import type { ReadonlyStore } from '@pluxel/core/store'
import {
	readWorkbenchDescriptor,
	type WorkbenchDescriptorApi,
	type WorkbenchDescriptorConsumerApi,
	type WorkbenchDescriptorState,
	type WorkbenchEntryLink,
	type WorkbenchRenderableDescriptor,
} from './definition.ts'
import type { WorkbenchSnapshot } from './portable-value.ts'

type ApiOf<Descriptor> = WorkbenchDescriptorApi<Descriptor>

type ConsumerApiOf<Descriptor> = WorkbenchDescriptorConsumerApi<Descriptor>

type StateOf<Descriptor> = WorkbenchDescriptorState<Descriptor>

// Keep an explicitly `any` descriptor permissive while preserving exact RpcStub inference for
// generated projections and every author-defined descriptor.
type StubOf<Api> = 0 extends 1 & Api ? any : Api extends RpcTarget ? RpcStub<Api> : never

// Factor descriptor projections into unconstrained type parameters and keep the view/attachment
// branches flat without intersecting a cross-module conditional alias, so deferred checks on generic
// descriptors do not eagerly expand capnweb's recursive RpcStub<T> against WorkbenchRenderableDescriptor.
type WorkbenchHookValueFor<Kind, State, Api, ConsumerApi> = Kind extends 'view'
	? [State] extends [never]
		? Readonly<{ api: StubOf<Api>; host: WorkbenchShellFacade }>
		: [Api] extends [never]
			? Readonly<{ store: ReadonlyStore<WorkbenchSnapshot<State>>; host: WorkbenchShellFacade }>
			: Readonly<{
					store: ReadonlyStore<WorkbenchSnapshot<State>>
					api: StubOf<Api>
					host: WorkbenchShellFacade
				}>
	: [ConsumerApi] extends [never]
		? Readonly<{ provider: StubOf<Api>; host: WorkbenchShellFacade }>
		: Readonly<{
				provider: StubOf<Api>
				consumer: StubOf<ConsumerApi & RpcTarget>
				host: WorkbenchShellFacade
			}>

export type WorkbenchHookValue<Descriptor extends WorkbenchRenderableDescriptor> =
	WorkbenchHookValueFor<
		Descriptor['kind'],
		StateOf<Descriptor>,
		ApiOf<Descriptor>,
		ConsumerApiOf<Descriptor>
	>

export type WorkbenchNotificationInput = Readonly<{
	title?: string
	message: string
	tone?: 'info' | 'success' | 'warning' | 'error'
}>

export type WorkbenchConfirmInput = Readonly<{
	title?: string
	message: string
	confirmLabel?: string
	cancelLabel?: string
	tone?: 'default' | 'danger'
}>

/** Open this View's route, an exact Plugin node's detail page, or a published entry on that node. */
export type WorkbenchDocumentInput = WorkbenchDocumentTitle &
	(
		| Readonly<{ path: string; plugin?: never; entry?: never }>
		| Readonly<{ plugin: PluginNodeAddress; path?: never; entry?: never }>
		| Readonly<{ entry: WorkbenchEntryLink; path?: never; plugin?: never }>
	)

export type WorkbenchNavigation = Readonly<{
	navigate(path: string): void
	openDocument(input: WorkbenchDocumentInput): void
}>

export type WorkbenchDocumentTitle = Readonly<{
	title: string
	meta?: string
}>

export type WorkbenchDocument = Readonly<{
	params: Readonly<Record<string, string>>
	setDirty(dirty: boolean): void
	setTitle(input: WorkbenchDocumentTitle): void
}>

/** Fixed browser behavior available to every hosted Plugin renderer. */
export type WorkbenchShellFacade = Readonly<{
	/** Borrowed management operations, or null when unavailable; revoked with this View. */
	management: WorkbenchManagementOperations | null
	locale: string
	colorScheme: 'light' | 'dark'
	notify(input: WorkbenchNotificationInput): void
	confirm(input: WorkbenchConfirmInput): Promise<boolean>
	navigation: WorkbenchNavigation | null
	document: WorkbenchDocument | null
}>

export type WorkbenchReactRuntime = Readonly<{
	identity: WorkbenchDeclarationIdentity
	opened: WorkbenchOpenedClientValue
	host: WorkbenchShellFacade
	/** @internal Synchronously closes renderer-owned resources before the opened RPC root is released. */
	ownerSignal: AbortSignal
}>

/** @internal Host-to-generated-wrapper ABI. Never pass this object to the Plugin component. */
export type WorkbenchBridgePayload = Readonly<{
	profile: 1
	handle: WorkbenchOpenedViewHandle
	host: WorkbenchShellFacade
	ownerSignal: AbortSignal
}>

const WorkbenchReactContext = createContext<WorkbenchReactRuntime | null>(null)

/** @internal Generated wrapper only. */
export function WorkbenchReactContextProvider({
	value,
	children,
}: Readonly<{ value: WorkbenchReactRuntime; children: ReactNode }>): ReactElement {
	return <WorkbenchReactContext.Provider value={value}>{children}</WorkbenchReactContext.Provider>
}

/** @internal Used by the renderer scope. */
export function useWorkbenchReactRuntime(): WorkbenchReactRuntime {
	const value = useContext(WorkbenchReactContext)
	if (!value) throw new Error('Workbench renderer is outside its generated Bridge')
	return value
}

/** @internal Binds the active Bridge roots to the renderer scope. */
export function resolveWorkbenchHookValue<Descriptor extends WorkbenchRenderableDescriptor>(
	runtime: WorkbenchReactRuntime,
	descriptor: Descriptor,
): WorkbenchHookValue<Descriptor> {
	const metadata = readWorkbenchDescriptor(descriptor)
	if (
		(metadata.kind !== 'view' && metadata.kind !== 'attachment') ||
		metadata.kind !== runtime.identity.kind ||
		metadata.key !== runtime.identity.key
	) {
		throw new Error('Workbench descriptor identity does not match this renderer')
	}
	if (metadata.kind === 'view') {
		if (runtime.opened.kind !== 'local') {
			throw new Error('Workbench View renderer received Attachment roots')
		}
		const { api, store } = runtime.opened
		return Object.freeze({
			...(api === undefined ? {} : { api }),
			...(store === undefined ? {} : { store }),
			host: runtime.host,
		}) as never
	}
	if (runtime.opened.kind !== 'attachment') {
		throw new Error('Workbench Attachment renderer received a local View root')
	}
	const consumer = runtime.opened.consumer
	return Object.freeze({
		provider: runtime.opened.provider,
		...(consumer === undefined ? {} : { consumer }),
		host: runtime.host,
	}) as never
}
