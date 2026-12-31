import {
	parsePluginDefinitionAddress,
	type BasePlugin,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
	type PluginRef,
} from '@pluxel/core'
import type { ReadonlyStore, Subscription } from '@pluxel/core/store'
import type { GenericSchema, GenericSchemaAsync, InferOutput } from 'valibot'
import type { RpcTarget } from 'capnweb'

import {
	assertExactKeys,
	isPlainRecord,
	parseWorkbenchPlacement,
	parseWorkbenchSourcePath,
	requiredUtf8Text,
	type WorkbenchPlacement,
	type WorkbenchPlacementInput,
} from './entry-options.ts'
import {
	collectPlacementIcons,
	parseWorkbenchIconGlyphMap,
	type WorkbenchIconGlyphMap,
} from './icon-glyph.ts'
export type {
	WorkbenchGroup,
	WorkbenchIcon,
	WorkbenchNavigation,
	WorkbenchPanelPlacement,
	WorkbenchPlacement,
	WorkbenchPlacementInput,
	WorkbenchRoutePlacement,
	WorkbenchTabPlacement,
} from './entry-options.ts'

const definitions = new WeakMap<object, WorkbenchDefinitionMetadata>()
const definitionIcons = new WeakMap<object, WorkbenchIconGlyphMap>()
const descriptors = new WeakMap<object, 'unbound' | WorkbenchDescriptorMetadata>()
const DATA_SLOT: unique symbol = Symbol('pluxel.workbench.content-data')
const ACTION_SLOT: unique symbol = Symbol('pluxel.workbench.content-action')
const canonicalContentSlots = new WeakSet<object>()

const ENTRY_KEY = /^[A-Za-z][A-Za-z0-9_]*$/
const RESERVED_ENTRY_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'then'])
const PLUGIN_TARGET_MARKER = Symbol.for('@pluxel/core/plugin-target')
const PLUGIN_REF_MARKER = Symbol.for('@pluxel/core/plugin-ref')

declare const apiType: unique symbol
declare const consumerApiType: unique symbol
declare const stateType: unique symbol
declare const ownerType: unique symbol
declare const declarationType: unique symbol
declare const definitionType: unique symbol
declare const definedEntryType: unique symbol

interface Declaration {
	readonly [declarationType]: true
}

export type WorkbenchDefinedEntry<Entry = unknown> = Entry & Readonly<{ [definedEntryType]: true }>

export type WorkbenchContentSchema = GenericSchema | GenericSchemaAsync

export interface WorkbenchContentData<Schema extends WorkbenchContentSchema> {
	readonly [DATA_SLOT]: Readonly<{ schema: Schema }>
}

export interface WorkbenchContentAction<
	InputSchema extends WorkbenchContentSchema | undefined = undefined,
> {
	readonly [ACTION_SLOT]: Readonly<{
		label: string
		input: InputSchema
		form: InputSchema extends undefined ? 'none' : 'dialog' | 'embedded'
		confirm?: string
	}>
}

export type WorkbenchContentSlot =
	| WorkbenchContentData<WorkbenchContentSchema>
	| WorkbenchContentAction<undefined>
	| WorkbenchContentAction<WorkbenchContentSchema>

export type WorkbenchContentSlotMap = Readonly<Record<string, WorkbenchContentSlot>>

type DescriptorBrand<
	Api extends RpcTarget,
	ConsumerApi extends RpcTarget | never = never,
> = Declaration & {
	/** @internal Invariant phantom types; no property is emitted at runtime. */
	readonly [apiType]: (value: Api) => Api
	/** @internal Invariant phantom types; no property is emitted at runtime. */
	readonly [consumerApiType]: (value: ConsumerApi) => ConsumerApi
}

export type WorkbenchView<Api extends RpcTarget> = Readonly<{
	kind: 'view'
	hasState: false
	renderer: string
	placement: WorkbenchPlacement
	/** @internal Invariant state type, present only in the TypeScript descriptor. */
	[stateType]: (value: never) => never
}> &
	DescriptorBrand<Api>

export type WorkbenchStateView<State, Api extends RpcTarget | never = never> = Readonly<{
	kind: 'view'
	hasState: true
	renderer: string
	placement: WorkbenchPlacement
	/** @internal Invariant state type, present only in the TypeScript descriptor. */
	[stateType]: (value: State) => State
}> &
	DescriptorBrand<Api>

export interface WorkbenchContent<Slots extends WorkbenchContentSlotMap = {}> extends Declaration {
	readonly kind: 'content'
	readonly document: string
	readonly slots: Slots
	readonly placement: WorkbenchPlacement
}

export type WorkbenchAttachment<
	ProviderApi extends RpcTarget,
	ConsumerApi extends RpcTarget | never = never,
	Owner extends BasePlugin = BasePlugin,
> = Readonly<{
	kind: 'attachment'
	renderer: string
	place(
		placement: WorkbenchPlacementInput,
	): WorkbenchAttachmentPlacement<ProviderApi, ConsumerApi, Owner>
	/** @internal Covariant owner type, present only in the TypeScript descriptor. */
	readonly [ownerType]: () => Owner
}> &
	DescriptorBrand<ProviderApi, ConsumerApi>

export type WorkbenchAttachmentPlacement<
	ProviderApi extends RpcTarget,
	ConsumerApi extends RpcTarget | never = never,
	Owner extends BasePlugin = BasePlugin,
> = Readonly<{
	kind: 'attachment-placement'
	provider: WorkbenchAttachment<ProviderApi, ConsumerApi, Owner> & WorkbenchDefinedEntry
	placement: WorkbenchPlacement
	/** @internal Covariant owner type, present only in the TypeScript descriptor. */
	readonly [ownerType]: () => Owner
}> &
	DescriptorBrand<ProviderApi, ConsumerApi>

export type WorkbenchEntry = Readonly<{
	kind: 'view' | 'attachment' | 'attachment-placement' | 'content'
}>

/** @internal Existential descriptor shapes used across the fixed Workbench entries. */
export type WorkbenchRenderableDescriptor = WorkbenchDefinedEntry &
	(
		| Readonly<{
				kind: 'view'
				hasState: boolean
				renderer: string
				placement: WorkbenchPlacement
		  }>
		| Readonly<{
				kind: 'attachment'
				renderer: string
				place(placement: WorkbenchPlacementInput): WorkbenchEntry
		  }>
	)

/** @internal Extracts the invariant API brand without comparing it to `any`. */
export type WorkbenchDescriptorApi<Descriptor> =
	Descriptor extends Readonly<{
		readonly [apiType]: (value: infer Api) => unknown
	}>
		? [Api] extends [never]
			? never
			: Api extends RpcTarget
				? Api
				: never
		: never

/** @internal Extracts the optional invariant consumer API brand, including `never`. */
export type WorkbenchDescriptorConsumerApi<Descriptor> =
	Descriptor extends Readonly<{
		readonly [consumerApiType]: (value: infer Api) => unknown
	}>
		? [Api] extends [never]
			? never
			: Api extends RpcTarget
				? Api
				: never
		: never

/** @internal Extracts the View state brand, including `never` for API-only Views. */
export type WorkbenchDescriptorState<Descriptor> =
	Descriptor extends Readonly<{
		[stateType]: (value: infer State) => unknown
	}>
		? State
		: never

/** @internal Extracts the owning Plugin type from a Workbench attachment or placement descriptor. */
export type WorkbenchDescriptorOwner<Descriptor> =
	Descriptor extends Readonly<{
		readonly [ownerType]: () => infer Owner
	}>
		? Owner extends BasePlugin
			? Owner
			: BasePlugin
		: BasePlugin

export type WorkbenchEntryMap = Readonly<Record<string, WorkbenchEntry>>

export type WorkbenchDefinition<
	Entries extends WorkbenchEntryMap,
	Owner extends BasePlugin = BasePlugin,
> = Readonly<{
	[Key in keyof Entries]: WorkbenchDefinedEntry<
		Entries[Key] extends { readonly kind: 'attachment' }
			? WorkbenchAttachment<
					WorkbenchDescriptorApi<Entries[Key]>,
					WorkbenchDescriptorConsumerApi<Entries[Key]>,
					Owner
				>
			: Entries[Key]
	>
}> & {
	readonly [definitionType]: true
	readonly [ownerType]: () => Owner
}

export type AnyWorkbenchDefinition = WorkbenchDefinition<WorkbenchEntryMap, BasePlugin>

export type WorkbenchPrincipal = Readonly<{
	provider: string
	subject: string
	displayName?: string
}>

export type WorkbenchViewOpenContext = Readonly<{
	principal: WorkbenchPrincipal
	params: Readonly<Record<string, string>>
	signal: AbortSignal
}>

export type WorkbenchAttachmentOpenContext = WorkbenchViewOpenContext &
	Readonly<{
		consumer: Readonly<{ node: PluginNodeAddress }>
	}>

export type WorkbenchTargetFactory<Api extends RpcTarget> = (
	context: WorkbenchViewOpenContext,
) => Api | Promise<Api>

// Store and ReadonlyStore have distinct private atoms upstream. Accept their common read surface.
type StoreReader<State> = Pick<ReadonlyStore<State>, 'state' | 'get' | 'subscribe'>

type ViewBinding<Api extends RpcTarget, State> = [State] extends [never]
	? Api
	: Readonly<
			{ store: StoreReader<State> } & ([Api] extends [never] ? { api?: never } : { api: Api })
		>

type ViewFactory<Api extends RpcTarget, State> = (
	context: WorkbenchViewOpenContext,
) => ViewBinding<Api, State> | Promise<ViewBinding<Api, State>>

export type WorkbenchAttachmentTargetFactory<Api extends RpcTarget> = (
	context: WorkbenchAttachmentOpenContext,
) => Api | Promise<Api>

type WorkbenchContentSlotsOf<Entry> = Entry extends WorkbenchContent<infer Slots> ? Slots : never

type WorkbenchContentDataKey<Slots extends WorkbenchContentSlotMap> = {
	[Key in keyof Slots & string]: Slots[Key] extends WorkbenchContentData<any> ? Key : never
}[keyof Slots & string]

type WorkbenchContentActionKey<Slots extends WorkbenchContentSlotMap> = {
	[Key in keyof Slots & string]: Slots[Key] extends WorkbenchContentAction<any> ? Key : never
}[keyof Slots & string]

type WorkbenchContentDataValue<Value> = Value extends readonly unknown[]
	? { readonly [Key in keyof Value]: WorkbenchContentDataValue<Value[Key]> }
	: Value extends object
		? { readonly [Key in keyof Value]: WorkbenchContentDataValue<Value[Key]> }
		: Value

type WorkbenchContentDataValues<Slots extends WorkbenchContentSlotMap> = Readonly<{
	[Key in WorkbenchContentDataKey<Slots>]: Slots[Key] extends WorkbenchContentData<infer Schema>
		? WorkbenchContentDataValue<InferOutput<Schema>>
		: never
}>

export type WorkbenchContentActionResult =
	| void
	| Readonly<{ ok: true; message: string }>
	| Readonly<{ ok: false; message: string }>

type WorkbenchContentActionHandler<Slot extends WorkbenchContentSlot> =
	Slot extends WorkbenchContentAction<infer Schema>
		? Schema extends WorkbenchContentSchema
			? (
					input: InferOutput<Schema>,
				) => WorkbenchContentActionResult | Promise<WorkbenchContentActionResult>
			: () => WorkbenchContentActionResult | Promise<WorkbenchContentActionResult>
		: never

type WorkbenchContentActionHandlers<Slots extends WorkbenchContentSlotMap> = Readonly<{
	[Key in WorkbenchContentActionKey<Slots>]: WorkbenchContentActionHandler<Slots[Key]>
}>

export type WorkbenchContentBinding<Slots extends WorkbenchContentSlotMap> = ([
	WorkbenchContentDataKey<Slots>,
] extends [never]
	? Readonly<{ load?: never; subscribe?: never; store?: never }>
	: | Readonly<{
				load(): WorkbenchContentDataValues<Slots> | Promise<WorkbenchContentDataValues<Slots>>
				/** Subscribe before the first load. This open releases the returned subscription. */
				subscribe?(changed: () => void): Disposable | (() => void) | Subscription
				store?: undefined
		  }>
		| Readonly<{
				store: StoreReader<WorkbenchContentDataValues<Slots>>
				load?: undefined
				subscribe?: undefined
		  }>) &
	([WorkbenchContentActionKey<Slots>] extends [never]
		? Readonly<{ actions?: never }>
		: Readonly<{ actions: WorkbenchContentActionHandlers<Slots> }>)

export type WorkbenchContentFactory<Slots extends WorkbenchContentSlotMap> = (
	context: WorkbenchViewOpenContext,
) => WorkbenchContentBinding<Slots> | Promise<WorkbenchContentBinding<Slots>>

type BindingFor<Entry extends WorkbenchEntry> =
	Entry extends Readonly<{ kind: 'view' }>
		? ViewFactory<WorkbenchDescriptorApi<Entry>, WorkbenchDescriptorState<Entry>>
		: Entry extends Readonly<{ kind: 'attachment' }>
			? WorkbenchAttachmentTargetFactory<WorkbenchDescriptorApi<Entry>>
			: Entry extends Readonly<{ kind: 'attachment-placement' }>
				? [WorkbenchDescriptorConsumerApi<Entry>] extends [never]
					? Readonly<{ provider: WorkbenchDescriptorOwner<Entry> }>
					: Readonly<{
							provider: WorkbenchDescriptorOwner<Entry>
							consumer: WorkbenchTargetFactory<WorkbenchDescriptorConsumerApi<Entry>>
						}>
				: Entry extends WorkbenchContent<infer Slots>
					? WorkbenchContentFactory<Slots>
					: never

type WorkbenchBindingKey<Definition extends AnyWorkbenchDefinition> = {
	[Key in keyof Definition & string]: Definition[Key] extends Readonly<{ kind: 'content' }>
		? keyof WorkbenchContentSlotsOf<Definition[Key]> extends never
			? never
			: Key
		: Key
}[keyof Definition & string]

export type WorkbenchBindings<Definition extends AnyWorkbenchDefinition> = {
	-readonly [Key in WorkbenchBindingKey<Definition>]: BindingFor<Definition[Key]>
}

/** @internal Shared by the public Context view and its Runtime implementation. */
export type WorkbenchPublishBindings<Definition extends AnyWorkbenchDefinition> =
	WorkbenchBindingKey<Definition> extends never
		? readonly []
		: readonly [bindings: WorkbenchBindings<Definition>]

type WorkbenchLinkKey<Definition extends AnyWorkbenchDefinition> = {
	[Key in keyof Definition & string]: Definition[Key] extends { readonly kind: 'attachment' }
		? never
		: Key
}[keyof Definition & string]

/** A portable address for a declared tab or route on an exact Plugin node. A parameter route needs a concrete location. */
export type WorkbenchEntryLink = Readonly<{
	target: PluginNodeAddress
	entryKey: string
	location?: string
}>

/** A handle to one Plugin generation's published definition. */
export interface WorkbenchPublication<Definition extends AnyWorkbenchDefinition> {
	/**
	 * Link to a tab or route on this node. For a parameterized route, supply
	 * the original string for each named segment. Tabs and static routes keep
	 * the entry key so links can follow changes to the declared path.
	 */
	link(
		key: WorkbenchLinkKey<Definition>,
		params?: Readonly<Record<string, string>>,
	): WorkbenchEntryLink
}

export interface PluginWorkbench {
	publish<const Definition extends AnyWorkbenchDefinition>(
		definition: Definition,
		...bindings: WorkbenchPublishBindings<Definition>
	): WorkbenchPublication<Definition>
}

type WorkbenchEntryDeclaration =
	| Readonly<{
			kind: 'view'
			hasState: boolean
			renderer: string
			placement: WorkbenchPlacement
	  }>
	| Readonly<{
			kind: 'attachment'
			renderer: string
	  }>
	| Readonly<{
			kind: 'attachment-placement'
			provider: Extract<WorkbenchRenderableDescriptor, { kind: 'attachment' }>
			placement: WorkbenchPlacement
	  }>
	| Readonly<{
			kind: 'content'
			document: string
			slots: WorkbenchContentSlotMap
			placement: WorkbenchPlacement
	  }>

export type WorkbenchDescriptorMetadata = WorkbenchEntryDeclaration &
	Readonly<{ key: string; moduleUrl: string }>

export type WorkbenchDefinitionMetadata = Readonly<{
	owner: PluginDefinitionAddress
	entries: readonly WorkbenchDescriptorMetadata[]
}>

export type WorkbenchContentDataMetadata = Readonly<{
	kind: 'data'
	schema: WorkbenchContentSchema
}>

export type WorkbenchContentActionMetadata = Readonly<{
	kind: 'action'
	label: string
	input?: WorkbenchContentSchema
	form: 'none' | 'dialog' | 'embedded'
	confirm?: string
}>

export type WorkbenchContentSlotMetadata =
	| WorkbenchContentDataMetadata
	| WorkbenchContentActionMetadata

function data<Schema extends WorkbenchContentSchema>(schema: Schema): WorkbenchContentData<Schema> {
	assertValibotSchema('data', schema)
	const slot = Object.freeze({ [DATA_SLOT]: Object.freeze({ schema }) })
	canonicalContentSlots.add(slot)
	return slot
}

function action(input: {
	label: string
	input?: never
	form?: never
	confirm?: string
}): WorkbenchContentAction<undefined>
function action<const InputSchema extends WorkbenchContentSchema>(input: {
	label: string
	input: InputSchema
	/** Form display mode for input schemas. @defaultValue 'dialog' */
	form?: 'dialog' | 'embedded'
	confirm?: string
}): WorkbenchContentAction<InputSchema>
function action(input?: {
	label?: unknown
	input?: unknown
	form?: unknown
	confirm?: unknown
}): WorkbenchContentAction<WorkbenchContentSchema> | WorkbenchContentAction<undefined> {
	if (input === undefined) {
		throw new TypeError('[workbench] action(): options are required')
	}
	assertExactKeys('action', input, ['label', 'input', 'form', 'confirm'])
	const label = requiredUtf8Text('action', 'label', input.label, 128)
	const confirm =
		input.confirm === undefined
			? undefined
			: requiredUtf8Text('action', 'confirm', input.confirm, 1_024)
	if (input.input === undefined) {
		if (input.form !== undefined) {
			throw new TypeError('[workbench] action(): form requires an input schema')
		}
		const slot = Object.freeze({
			[ACTION_SLOT]: Object.freeze({
				label,
				input: undefined,
				form: 'none' as const,
				...(confirm === undefined ? {} : { confirm }),
			}),
		})
		canonicalContentSlots.add(slot)
		return slot
	}
	assertValibotSchema('action', input.input)
	if (input.form !== undefined && input.form !== 'dialog' && input.form !== 'embedded') {
		throw new TypeError('[workbench] action(): form must be "dialog" or "embedded"')
	}
	const form = input.form === 'embedded' ? 'embedded' : 'dialog'
	const slot = Object.freeze({
		[ACTION_SLOT]: Object.freeze({
			label,
			input: input.input,
			form,
			...(confirm === undefined ? {} : { confirm }),
		}),
	})
	canonicalContentSlots.add(slot)
	return slot
}

function view<Api extends RpcTarget>(input: {
	renderer: string
	placement: WorkbenchPlacementInput
}): WorkbenchView<Api> {
	assertExactKeys('view', input, ['renderer', 'placement'])
	return descriptor({
		kind: 'view',
		hasState: false,
		renderer: parseWorkbenchSourcePath('renderer', input.renderer),
		placement: parseWorkbenchPlacement(input.placement),
	}) as WorkbenchView<Api>
}

function stateView<State, Api extends RpcTarget | never = never>(input: {
	renderer: string
	placement: WorkbenchPlacementInput
}): WorkbenchStateView<State, Api> {
	assertExactKeys('stateView', input, ['renderer', 'placement'])
	return descriptor({
		kind: 'view',
		hasState: true,
		renderer: parseWorkbenchSourcePath('renderer', input.renderer),
		placement: parseWorkbenchPlacement(input.placement),
	}) as WorkbenchStateView<State, Api>
}

function content(input: {
	document: string
	placement: WorkbenchPlacementInput
	slots?: never
}): WorkbenchContent<{}>
function content<const Slots extends WorkbenchContentSlotMap>(input: {
	document: string
	slots: Slots
	placement: WorkbenchPlacementInput
}): WorkbenchContent<Slots>
function content(input: {
	document: string
	slots?: WorkbenchContentSlotMap
	placement: WorkbenchPlacementInput
}): WorkbenchContent<WorkbenchContentSlotMap> {
	assertExactKeys('content', input, ['document', 'slots', 'placement'])
	return descriptor({
		kind: 'content',
		document: parseWorkbenchSourcePath('document', input.document),
		slots: normalizeContentSlots(Object.hasOwn(input, 'slots') ? input.slots : {}),
		placement: parseWorkbenchPlacement(input.placement),
	}) as WorkbenchContent<WorkbenchContentSlotMap>
}

function attachment<
	ProviderApi extends RpcTarget,
	ConsumerApi extends RpcTarget | never = never,
>(input: {
	renderer: string
}): Omit<WorkbenchAttachment<ProviderApi, ConsumerApi>, 'place' | typeof ownerType> {
	assertExactKeys('attachment', input, ['renderer'])
	return descriptor({
		kind: 'attachment',
		renderer: parseWorkbenchSourcePath('renderer', input.renderer),
	}) as Omit<WorkbenchAttachment<ProviderApi, ConsumerApi>, 'place' | typeof ownerType>
}

function defineAttachment(metadata: Extract<WorkbenchDescriptorMetadata, { kind: 'attachment' }>) {
	const provider = descriptor(
		{
			kind: 'attachment' as const,
			renderer: metadata.renderer,
			place(placement: WorkbenchPlacementInput): WorkbenchEntry {
				return descriptor({
					kind: 'attachment-placement',
					provider,
					placement: parseWorkbenchPlacement(placement),
				})
			},
		},
		metadata,
	)
	return provider
}

function define<
	Owner extends BasePlugin,
	const Entries extends Readonly<
		Record<
			string,
			WorkbenchEntryDeclaration & Declaration & { readonly [definedEntryType]?: never }
		>
	>,
>(input: {
	owner: PluginRef<Owner>
	moduleUrl: string | URL
	entries: Entries
}): WorkbenchDefinition<Entries, Owner> {
	assertExactKeys('define', input, ['owner', 'moduleUrl', 'entries'])
	const owner = parseOwnerRef(input.owner)
	const moduleUrl = parseModuleUrl(input.moduleUrl)
	const entriesInput = input.entries
	if (!isPlainRecord(entriesInput)) {
		throw new TypeError('[workbench] define(): entries must be a plain record')
	}
	if (Object.keys(entriesInput).length === 0) {
		throw new TypeError('[workbench] define(): entries must not be empty')
	}

	const output: Record<string, WorkbenchEntry> = Object.create(null)
	const entries: WorkbenchDescriptorMetadata[] = []
	let defaultTabKey: string | undefined
	for (const [key, raw] of Object.entries(entriesInput)) {
		assertEntryKey(key)
		const existing = descriptors.get(raw)
		if (!existing) {
			throw new TypeError('[workbench] definition contains an invalid entry descriptor')
		}
		if (existing !== 'unbound') {
			throw new TypeError(
				`[workbench] define(): entry "${key}" already belongs to a Workbench definition`,
			)
		}
		if (raw.kind !== 'attachment' && raw.placement.kind === 'tab' && raw.placement.default) {
			if (defaultTabKey !== undefined) {
				throw new TypeError(
					`[workbench] define(): at most one tab may set default: true (found "${defaultTabKey}" and "${key}")`,
				)
			}
			defaultTabKey = key
		}
		const metadata = Object.freeze({ ...raw, key, moduleUrl })
		entries.push(metadata)
		output[key] =
			metadata.kind === 'attachment' ? defineAttachment(metadata) : descriptor({ ...raw }, metadata)
	}

	definitions.set(output, Object.freeze({ owner, entries: Object.freeze(entries) }))
	return Object.freeze(output) as WorkbenchDefinition<Entries, Owner>
}

function parseOwnerRef(input: unknown): PluginDefinitionAddress {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('[workbench] define(): owner must be a PluginRef from definePluginRef<T>()')
	}
	if (Object.getOwnPropertyDescriptor(input, PLUGIN_TARGET_MARKER)) {
		throw new TypeError(
			'[workbench] define(): owner must be a PluginRef, not a Plugin target or descriptor',
		)
	}
	if (Object.getOwnPropertyDescriptor(input, PLUGIN_REF_MARKER)) {
		const definitionAddress = (input as { definitionAddress?: unknown }).definitionAddress
		if (typeof definitionAddress !== 'function') {
			throw new TypeError('[workbench] define(): invalid PluginRef')
		}
		return parsePluginDefinitionAddress(definitionAddress.call(input))
	}
	if (
		isPlainRecord(input) &&
		Object.keys(input).length === 1 &&
		typeof input.definitionAddress === 'function'
	) {
		return parsePluginDefinitionAddress((input.definitionAddress as () => unknown)())
	}
	throw new TypeError('[workbench] define(): owner must be a PluginRef from definePluginRef<T>()')
}

function descriptor<T extends object>(value: T, metadata?: WorkbenchDescriptorMetadata): T {
	descriptors.set(value, metadata ?? 'unbound')
	return Object.freeze(value)
}

function normalizeContentSlots(input: unknown): WorkbenchContentSlotMap {
	if (!isPlainRecord(input)) {
		throw new TypeError('[workbench] content(): slots must be a plain record')
	}
	const output: Record<string, WorkbenchContentSlot> = Object.create(null)
	for (const [key, slot] of Object.entries(input)) {
		assertEntryKey(key)
		readContentSlotMetadata(slot)
		output[key] = slot as WorkbenchContentSlot
	}
	return Object.freeze(output)
}

function readContentSlotMetadata(value: unknown): WorkbenchContentSlotMetadata {
	if (!value || typeof value !== 'object' || !canonicalContentSlots.has(value)) {
		throw new TypeError(
			'[workbench] content(): every slot must be created by workbench.data() or action()',
		)
	}
	const record = value as Record<PropertyKey, unknown>
	const dataMetadata = record[DATA_SLOT]
	if (dataMetadata && typeof dataMetadata === 'object') {
		return Object.freeze({
			kind: 'data',
			schema: (dataMetadata as { schema: WorkbenchContentSchema }).schema,
		})
	}
	const actionMetadata = record[ACTION_SLOT]
	if (actionMetadata && typeof actionMetadata === 'object') {
		const metadata = actionMetadata as {
			label: string
			input?: WorkbenchContentSchema
			form: 'none' | 'dialog' | 'embedded'
			confirm?: string
		}
		return Object.freeze({
			kind: 'action',
			label: metadata.label,
			...(metadata.input === undefined ? {} : { input: metadata.input }),
			form: metadata.form,
			...(metadata.confirm === undefined ? {} : { confirm: metadata.confirm }),
		})
	}
	throw new TypeError(
		'[workbench] content(): every slot must be created by workbench.data() or action()',
	)
}

function assertValibotSchema(
	api: 'data' | 'action',
	value: unknown,
): asserts value is WorkbenchContentSchema {
	if (
		!value ||
		typeof value !== 'object' ||
		(value as { kind?: unknown }).kind !== 'schema' ||
		(value as { ['~standard']?: { version?: unknown; vendor?: unknown } })['~standard']?.version !==
			1 ||
		(value as { ['~standard']?: { version?: unknown; vendor?: unknown } })['~standard']?.vendor !==
			'valibot'
	) {
		throw new TypeError(`[workbench] ${api}(): schema must be a Valibot schema`)
	}
}

function parseModuleUrl(input: string | URL): string {
	let url: URL
	try {
		url = new URL(input)
	} catch (cause) {
		throw new TypeError('[workbench] define(): moduleUrl must be an absolute URL', { cause })
	}
	if (url.protocol !== 'file:' && url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new TypeError('[workbench] define(): moduleUrl must use file:, http: or https:')
	}
	if (url.href.length > 8_192) {
		throw new TypeError('[workbench] define(): moduleUrl exceeds the supported length')
	}
	return url.href
}

function assertEntryKey(key: string): void {
	if (key.length > 128 || !ENTRY_KEY.test(key) || RESERVED_ENTRY_KEYS.has(key)) {
		throw new TypeError(`[workbench] define(): invalid entry key "${key}"`)
	}
}

/** @internal Toolchain/server lowering only. */
export function readWorkbenchDefinition(
	definition: AnyWorkbenchDefinition,
): WorkbenchDefinitionMetadata {
	const metadata = definitions.get(definition)
	if (!metadata) throw new TypeError('[workbench] invalid Workbench definition')
	return metadata
}

/** @internal Compiler-only attachment of lowered icon glyphs onto a Workbench definition. */
export function attachWorkbenchDefinitionIcons<Definition extends AnyWorkbenchDefinition>(
	definition: Definition,
	icons: WorkbenchIconGlyphMap,
): Definition {
	const metadata = readWorkbenchDefinition(definition)
	if (definitionIcons.has(definition)) {
		throw new TypeError('[workbench] definition icons have already been attached')
	}
	const referenced = new Set<string>()
	for (const entry of metadata.entries) {
		if (entry.kind !== 'attachment') collectPlacementIcons(entry.placement, referenced)
	}
	const validated = parseWorkbenchIconGlyphMap(icons, referenced, 'definition icons')
	if (Object.keys(validated).length > 0) {
		definitionIcons.set(definition, validated)
	}
	return definition
}

/** @internal Server layout aggregation only. */
export function readWorkbenchDefinitionIcons(
	definition: AnyWorkbenchDefinition,
): WorkbenchIconGlyphMap | undefined {
	readWorkbenchDefinition(definition)
	return definitionIcons.get(definition)
}

/** @internal Toolchain/server lowering only. */
export function readWorkbenchDescriptor(entry: WorkbenchEntry): WorkbenchDescriptorMetadata {
	const metadata = descriptors.get(entry)
	if (!metadata) throw new TypeError('[workbench] invalid entry descriptor')
	if (metadata === 'unbound')
		throw new TypeError('[workbench] descriptor is not owned by a Workbench definition')
	return metadata
}

/** @internal Runtime publication compiler only. */
export function readWorkbenchContentSlot(slot: WorkbenchContentSlot): WorkbenchContentSlotMetadata {
	return readContentSlotMetadata(slot)
}

export const workbench: Readonly<{
	define: typeof define
	view: typeof view
	stateView: typeof stateView
	content: typeof content
	attachment: typeof attachment
	data: typeof data
	action: typeof action
}> = Object.freeze({
	define,
	view,
	stateView,
	content,
	attachment,
	data,
	action,
})
