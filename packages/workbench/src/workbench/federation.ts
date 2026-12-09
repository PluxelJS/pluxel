import { bindWorkbenchManagement, type WorkbenchManagementOperations } from './management.ts'
export type { WorkbenchManagementOperations } from './management.ts'
import {
	createInstance,
	type ModuleFederation,
	type ModuleFederationRuntimePlugin,
} from '@module-federation/runtime'
import * as BridgeReact from '@module-federation/bridge-react/v19'
import { parsePluginNodeAddress } from '@pluxel/core'
import {
	WORKBENCH_FEDERATION_RUNTIME_VERSION,
	WORKBENCH_FEDERATION_SHARED_MODULES,
	WORKBENCH_FEDERATION_SHARE_STRATEGY,
	createWorkbenchFederationCompatibilitySet,
	workbenchDeclarationIdentityEqual,
	type WorkbenchFederationSharedModule,
} from '@pluxel/core/federation'
import * as MantineCore from '@mantine/core'
import * as MantineHooks from '@mantine/hooks'
import * as React from 'react'
import * as ReactJsxDevRuntime from 'react/jsx-dev-runtime'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import { version as runtimeVersion } from '../../package.json'
import * as Workbench from '../index.ts'
import type { RpcStub } from 'capnweb'
import * as WorkbenchClient from './client.ts'
import * as WorkbenchMantine from '../mantine/index.ts'
import {
	openWorkbenchEntry,
	type WorkbenchClientFederatedOpenResult,
	type WorkbenchOpenedViewHandle,
} from './client.ts'
import type { WorkbenchFederatedLayoutEntry, WorkbenchSessionApi } from './client-protocol.ts'
import { bindWorkbenchOpenedViewOwner, workbenchOpenedViewSignal } from './opened-entry.ts'
import { readWorkbenchEntryLink } from './shortcuts.ts'
import * as WorkbenchReactInternal from './react-internal.tsx'
import * as WorkbenchReact from './react.tsx'
import {
	readWorkbenchBridgeIdentity,
	readWorkbenchBridgeProvider,
	type WorkbenchBridgeProvider,
} from './react-internal.tsx'
import type {
	WorkbenchBridgePayload,
	WorkbenchConfirmInput,
	WorkbenchDocumentInput,
	WorkbenchDocumentTitle,
	WorkbenchHostFacade,
	WorkbenchNavigation,
	WorkbenchNotificationInput,
} from './react-context.tsx'
export type {
	WorkbenchConfirmInput,
	WorkbenchDocumentTitle,
	WorkbenchHostFacade,
	WorkbenchNavigation,
	WorkbenchNotificationInput,
} from './react-context.tsx'

const FEDERATION_STATE = Symbol.for('pluxel.workbench.federation.profile1')
const BRIDGE_PAYLOAD_FIELD = '__pluxelWorkbench' as const

type FederationState = Readonly<{
	runtime: ModuleFederation
	remotes: Map<string, string>
}>

type WorkbenchBridgeApplication = ReturnType<WorkbenchBridgeProvider>

const WORKBENCH_SHARED_IMPLEMENTATIONS = {
	react: React,
	'react/jsx-runtime': ReactJsxRuntime,
	'react/jsx-dev-runtime': ReactJsxDevRuntime,
	'react-dom': ReactDom,
	'react-dom/client': ReactDomClient,
	'@mantine/core': MantineCore,
	'@mantine/hooks': MantineHooks,
	'@module-federation/bridge-react': BridgeReact,
	'@pluxel/workbench': Workbench,
	'@pluxel/workbench/client': WorkbenchClient,
	'@pluxel/workbench/react': WorkbenchReact,
	'@pluxel/workbench/mantine': WorkbenchMantine,
	'@pluxel/workbench/internal/react': WorkbenchReactInternal,
} satisfies Readonly<Record<WorkbenchFederationSharedModule, unknown>>

export type WorkbenchHostDocumentBindings = Readonly<{
	params: Readonly<Record<string, string>>
	setDirty(dirty: boolean): void
	setTitle(input: WorkbenchDocumentTitle): void
	reset(): void
}>

export type CreateWorkbenchViewHostInput = Readonly<{
	/** Explicitly borrow the authenticated session's unary management operations. Omitted means unavailable. */
	management?: WorkbenchManagementOperations
	locale: string
	colorScheme: 'light' | 'dark'
	notify(input: WorkbenchNotificationInput): void
	confirm(input: WorkbenchConfirmInput): Promise<boolean>
	navigation?: WorkbenchNavigation
	document?: WorkbenchHostDocumentBindings
}>

const workbenchViewHostOwnerSignals = new WeakMap<WorkbenchViewHostHandle, AbortSignal>()

/** Per-open host behavior scope, closed after Bridge destroy and before the Cap'n Web result. */
export class WorkbenchViewHostHandle implements Disposable {
	readonly facade: WorkbenchHostFacade
	readonly #scope = new AbortController()
	readonly #document?: WorkbenchHostDocumentBindings
	#locale: string
	#colorScheme: 'light' | 'dark'
	#active = true

	/** @internal Use `createWorkbenchViewHost()`. */
	constructor(input: CreateWorkbenchViewHostInput) {
		assertHostBindings(input)
		this.#locale = readLocale(input.locale)
		this.#colorScheme = readColorScheme(input.colorScheme)
		this.#document = input.document
		workbenchViewHostOwnerSignals.set(this, this.#scope.signal)
		const navigation = input.navigation
			? Object.freeze({
					navigate: (path: string) => {
						this.#assertActive()
						input.navigation!.navigate(readRelativePath(path))
					},
					openDocument: (value: WorkbenchDocumentInput) => {
						this.#assertActive()
						input.navigation!.openDocument(readDocumentInput(value))
					},
				})
			: null
		const document = input.document
			? Object.freeze({
					params: freezeParams(input.document.params),
					setDirty: (dirty: boolean) => {
						if (typeof dirty !== 'boolean') {
							throw new TypeError('[workbench/federation] dirty must be boolean')
						}
						// Clearing dirty during React's deferred unmount cleanup is an idempotent no-op
						// because host disposal already resets dirty to false.
						if (!this.#active && !dirty) return
						this.#assertActive()
						input.document!.setDirty(dirty)
					},
					setTitle: (value: WorkbenchDocumentTitle) => {
						this.#assertActive()
						input.document!.setTitle(
							Object.freeze({
								title: readRequiredText(value.title, 'document title', 256),
								...(value.meta === undefined
									? {}
									: { meta: readRequiredText(value.meta, 'document meta', 256) }),
							}),
						)
					},
				})
			: null

		const getLocale = () => this.#locale
		const getColorScheme = () => this.#colorScheme
		const assertActive = () => this.#assertActive()
		this.facade = Object.freeze({
			management: input.management ? bindWorkbenchManagement(input.management, assertActive) : null,
			get locale() {
				return getLocale()
			},
			get colorScheme() {
				return getColorScheme()
			},
			notify(value: WorkbenchNotificationInput) {
				assertActive()
				input.notify(normalizeNotification(value))
			},
			confirm(value: WorkbenchConfirmInput) {
				assertActive()
				return Promise.resolve(input.confirm(normalizeConfirm(value))).then((confirmed) => {
					if (typeof confirmed !== 'boolean') {
						throw new TypeError('[workbench/federation] host confirm result must be boolean')
					}
					return confirmed
				})
			},
			navigation,
			document,
		})
	}

	get active(): boolean {
		return this.#active
	}

	updateAppearance(input: Readonly<{ locale: string; colorScheme: 'light' | 'dark' }>): void {
		this.#assertActive()
		this.#locale = readLocale(input.locale)
		this.#colorScheme = readColorScheme(input.colorScheme)
	}

	[Symbol.dispose](): void {
		if (!this.#active) return
		this.#active = false
		this.#scope.abort(new Error('Workbench View host closed'))
		if (this.#document) {
			try {
				this.#document.setDirty(false)
			} finally {
				this.#document.reset()
			}
		}
	}

	#assertActive(): void {
		if (!this.#active) throw this.#scope.signal.reason
	}
}

export function createWorkbenchViewHost(
	input: CreateWorkbenchViewHostInput,
): WorkbenchViewHostHandle {
	return new WorkbenchViewHostHandle(input)
}

export type OpenFederatedWorkbenchViewInput = Readonly<{
	session: RpcStub<WorkbenchSessionApi>
	entry: WorkbenchFederatedLayoutEntry
	layoutRevision: number
	location?: string
	dom: HTMLElement
	host: WorkbenchViewHostHandle
}>

export type OpenFederatedWorkbenchViewResult =
	| Readonly<{ ok: true; view: FederatedWorkbenchView }>
	| Exclude<WorkbenchClientFederatedOpenResult, { ok: true }>

/** One exact MF Bridge application paired with one opened Cap'n Web result. */
export class FederatedWorkbenchView implements Disposable {
	readonly #application: WorkbenchBridgeApplication
	readonly #dom: HTMLElement
	readonly #moduleName: string
	readonly #opened: WorkbenchOpenedViewHandle
	readonly #host: WorkbenchViewHostHandle
	#active = true

	/** @internal Created only after the first Bridge render succeeds. */
	constructor(input: {
		application: WorkbenchBridgeApplication
		dom: HTMLElement
		moduleName: string
		opened: WorkbenchOpenedViewHandle
		host: WorkbenchViewHostHandle
	}) {
		this.#application = input.application
		this.#dom = input.dom
		this.#moduleName = input.moduleName
		this.#opened = input.opened
		this.#host = input.host
	}

	get active(): boolean {
		return this.#active && !this.signal.aborted
	}

	get signal(): AbortSignal {
		return workbenchOpenedViewSignal(this.#opened)
	}

	async update(): Promise<void> {
		this.#assertActive()
		await this.#application.render(this.#renderInfo())
	}

	[Symbol.dispose](): void {
		if (!this.#active) return
		this.#active = false
		let failure: unknown
		try {
			this.#application.destroy({ dom: this.#dom, moduleName: this.#moduleName })
		} catch (error) {
			failure = error
		}
		try {
			this.#host[Symbol.dispose]()
		} catch (error) {
			failure = combineFailures(failure, error)
		}
		try {
			this.#opened[Symbol.dispose]()
		} catch (error) {
			failure = combineFailures(failure, error)
		}
		if (failure) throw failure
	}

	#renderInfo(): RenderInfo {
		return {
			dom: this.#dom,
			moduleName: this.#moduleName,
			[BRIDGE_PAYLOAD_FIELD]: bridgePayload(this.#opened, this.#host),
		}
	}

	#assertActive(): void {
		if (!this.#active) throw new Error('Federated Workbench View is closed')
		this.signal.throwIfAborted()
	}
}

type RenderInfo = Parameters<WorkbenchBridgeApplication['render']>[0] &
	Readonly<{ [BRIDGE_PAYLOAD_FIELD]: WorkbenchBridgePayload }>

/**
 * Profile 1's complete activation transaction: open exact roots, load the pinned Manifest expose,
 * validate the generated Bridge identity, and publish only after first render succeeds.
 */
export async function openFederatedWorkbenchView(
	input: OpenFederatedWorkbenchViewInput,
): Promise<OpenFederatedWorkbenchViewResult> {
	if (!(input.dom instanceof HTMLElement)) {
		throw new TypeError('[workbench/federation] dom must be an HTMLElement')
	}
	if (!(input.host instanceof WorkbenchViewHostHandle) || !input.host.active) {
		throw new TypeError('[workbench/federation] a fresh View host handle is required')
	}
	let opened: WorkbenchClientFederatedOpenResult
	try {
		opened = await openWorkbenchEntry(input.session, input.entry, {
			layoutRevision: input.layoutRevision,
			...(input.location === undefined ? {} : { location: input.location }),
		})
	} catch (error) {
		try {
			input.host[Symbol.dispose]()
		} catch (cleanupError) {
			throw combineFailures(error, cleanupError)
		}
		throw error
	}
	if (opened.ok === false) {
		input.host[Symbol.dispose]()
		return Object.freeze({
			ok: false as const,
			code: opened.code,
			...(opened.diagnosticId ? { diagnosticId: opened.diagnosticId } : {}),
		})
	}

	const handle = opened.handle
	if (!input.host.active) {
		handle[Symbol.dispose]()
		throw new WorkbenchReact.WorkbenchRendererError(
			'WORKBENCH_RENDERER_CLOSED',
			'[workbench/federation] View host closed during activation',
		)
	}
	let application: WorkbenchBridgeApplication | undefined
	let moduleName = ''
	try {
		bindWorkbenchOpenedViewOwner(handle, workbenchViewHostOwnerSignals.get(input.host)!)
		const signal = workbenchOpenedViewSignal(handle)
		signal.throwIfAborted()
		assertDocumentParams(input.host.facade, handle)
		const provider = await loadBridgeProvider(handle)
		if (!input.host.active) {
			throw new WorkbenchReact.WorkbenchRendererError(
				'WORKBENCH_RENDERER_CLOSED',
				'[workbench/federation] View host closed during activation',
			)
		}
		signal.throwIfAborted()
		application = provider()
		if (
			!application ||
			typeof application.render !== 'function' ||
			typeof application.destroy !== 'function'
		) {
			throw new TypeError('[workbench/federation] Bridge provider returned an invalid application')
		}
		moduleName = `${handle.federatedViewRef.producer}/${handle.federatedViewRef.expose.slice(2)}`
		await application.render({
			dom: input.dom,
			moduleName,
			[BRIDGE_PAYLOAD_FIELD]: bridgePayload(handle, input.host),
		})
		if (!input.host.active) {
			throw new WorkbenchReact.WorkbenchRendererError(
				'WORKBENCH_RENDERER_CLOSED',
				'[workbench/federation] View host closed during activation',
			)
		}
		signal.throwIfAborted()
		return Object.freeze({
			ok: true as const,
			view: new FederatedWorkbenchView({
				application,
				dom: input.dom,
				moduleName,
				opened: handle,
				host: input.host,
			}),
		})
	} catch (error) {
		let failure: unknown = error
		try {
			application?.destroy({ dom: input.dom, moduleName })
		} catch (cause) {
			failure = combineFailures(failure, cause)
		}
		try {
			input.host[Symbol.dispose]()
		} catch (cause) {
			failure = combineFailures(failure, cause)
		}
		try {
			handle[Symbol.dispose]()
		} catch (cause) {
			failure = combineFailures(failure, cause)
		}
		throw failure
	}
}

/** Returns the page-global, host-owned MF Runtime. No caller can configure or replace it. */
export function getWorkbenchFederationRuntime(): ModuleFederation {
	return federationState().runtime
}

async function loadBridgeProvider(handle: WorkbenchOpenedViewHandle) {
	const ref = handle.federatedViewRef
	const state = federationState()
	const existing = state.remotes.get(ref.producer)
	if (existing === undefined) {
		state.runtime.registerRemotes([{ name: ref.producer, entry: ref.manifestUrl, type: 'module' }])
		state.remotes.set(ref.producer, ref.manifestUrl)
	} else if (existing !== ref.manifestUrl) {
		throw new Error(
			`[workbench/federation] producer ${ref.producer} changed revision inside one document`,
		)
	}
	const moduleName = `${ref.producer}/${ref.expose.slice(2)}`
	const remote = await state.runtime.loadRemote<{ default?: unknown }>(moduleName, {
		from: 'runtime',
	})
	if (!remote || typeof remote !== 'object' || !Object.hasOwn(remote, 'default')) {
		throw new TypeError(`[workbench/federation] ${moduleName} has no default Bridge export`)
	}
	const provider = readWorkbenchBridgeProvider(remote.default)
	const identity = readWorkbenchBridgeIdentity(provider)
	if (!workbenchDeclarationIdentityEqual(identity, ref.descriptor)) {
		throw new TypeError(`[workbench/federation] ${moduleName} descriptor identity mismatch`)
	}
	return provider
}

function federationState(): FederationState {
	const global = globalThis as typeof globalThis & Record<PropertyKey, unknown>
	const existing = global[FEDERATION_STATE]
	if (existing !== undefined) return existing as FederationState
	const state: FederationState = Object.freeze({
		runtime: createInstance({
			name: 'pluxel_workbench_profile1',
			remotes: [],
			shareStrategy: WORKBENCH_FEDERATION_SHARE_STRATEGY,
			shared: fixedShared(),
			plugins: [trustedWorkbenchRuntimePlugin()],
		}),
		remotes: new Map(),
	})
	global[FEDERATION_STATE] = state
	return state
}

function fixedShared() {
	const compatibility = createWorkbenchFederationCompatibilitySet({
		react: React.version,
		reactDom: ReactDom.version,
		workbench: runtimeVersion,
	})
	return Object.fromEntries(
		WORKBENCH_FEDERATION_SHARED_MODULES.map((request) => [
			request,
			sharedModule(WORKBENCH_SHARED_IMPLEMENTATIONS[request], compatibility.shared[request]),
		]),
	)
}

function sharedModule(module: unknown, version: string) {
	return {
		version,
		lib: () => module as any,
		shareConfig: {
			singleton: true,
			strictVersion: true,
			requiredVersion: version,
		},
	}
}

function trustedWorkbenchRuntimePlugin(): ModuleFederationRuntimePlugin {
	return {
		name: 'pluxel-workbench-profile1-policy',
		version: WORKBENCH_FEDERATION_RUNTIME_VERSION,
		async fetch(url, init) {
			const resolved = resolveSameOriginUrl(url)
			return await globalThis.fetch(resolved, { ...init, credentials: 'same-origin' })
		},
	}
}

function resolveSameOriginUrl(input: string): string {
	const origin = globalThis.location?.origin
	if (!origin) return input
	const url = new URL(input, origin)
	if (url.origin !== origin) {
		throw new TypeError('[workbench/federation] cross-origin artifact request rejected')
	}
	return url.href
}

function bridgePayload(
	handle: WorkbenchOpenedViewHandle,
	host: WorkbenchViewHostHandle,
): WorkbenchBridgePayload {
	return Object.freeze({
		profile: 1,
		handle,
		host: host.facade,
		ownerSignal: workbenchOpenedViewSignal(handle),
	})
}

function assertDocumentParams(host: WorkbenchHostFacade, handle: WorkbenchOpenedViewHandle): void {
	if (!host.document) return
	const actual = host.document.params
	const expected = handle.params
	const actualKeys = Object.keys(actual).sort()
	const expectedKeys = Object.keys(expected).sort()
	if (
		actualKeys.length !== expectedKeys.length ||
		actualKeys.some((key, index) => key !== expectedKeys[index] || actual[key] !== expected[key])
	) {
		throw new TypeError('[workbench/federation] document params do not match server-derived params')
	}
}

function freezeParams(input: Readonly<Record<string, string>>) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('[workbench/federation] document params must be a record')
	}
	const output: Record<string, string> = Object.create(null)
	for (const [key, value] of Object.entries(input)) {
		if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') {
			throw new TypeError('[workbench/federation] invalid document params')
		}
		output[key] = value
	}
	return Object.freeze(output)
}

function readDocumentInput(value: WorkbenchDocumentInput): WorkbenchDocumentInput {
	if (
		!value ||
		typeof value !== 'object' ||
		['entry', 'plugin', 'path'].filter((key) => key in value).length !== 1
	) {
		throw new TypeError(
			'[workbench/federation] document requires exactly one of entry, plugin or path',
		)
	}
	const title = readRequiredText(value.title, 'document title', 256)
	const display =
		value.meta === undefined
			? { title }
			: { title, meta: readRequiredText(value.meta, 'document meta', 256) }
	if ('entry' in value)
		return Object.freeze({ ...display, entry: readWorkbenchEntryLink(value.entry) })
	if ('plugin' in value)
		return Object.freeze({ ...display, plugin: parsePluginNodeAddress(value.plugin) })
	return Object.freeze({ ...display, path: readRelativePath(value.path) })
}

function readRelativePath(input: string): string {
	const value = readRequiredText(input, 'navigation path', 2048)
	if (
		!value.startsWith('/') ||
		value.startsWith('//') ||
		value.includes('\\') ||
		value.includes('?') ||
		value.includes('#')
	) {
		throw new TypeError('[workbench/federation] navigation path must be canonical and relative')
	}
	const normalized = new URL(value, 'https://pluxel.invalid').pathname
	if (normalized !== value) {
		throw new TypeError('[workbench/federation] navigation path must be canonical and relative')
	}
	return value
}

function readLocale(input: unknown): string {
	return readRequiredText(input, 'locale', 128)
}

function readColorScheme(input: unknown): 'light' | 'dark' {
	if (input !== 'light' && input !== 'dark') {
		throw new TypeError('[workbench/federation] colorScheme must be light or dark')
	}
	return input
}

function normalizeNotification(input: unknown): WorkbenchNotificationInput {
	const record = readExactInput(input, 'notification', ['title', 'message', 'tone'])
	if (
		record.tone !== undefined &&
		record.tone !== 'info' &&
		record.tone !== 'success' &&
		record.tone !== 'warning' &&
		record.tone !== 'error'
	) {
		throw new TypeError('[workbench/federation] notification tone is invalid')
	}
	return Object.freeze({
		...(record.title === undefined
			? {}
			: { title: readRequiredText(record.title, 'notification title', 256) }),
		message: readRequiredText(record.message, 'notification message', 4_096),
		...(record.tone === undefined ? {} : { tone: record.tone }),
	}) as WorkbenchNotificationInput
}

function assertHostBindings(input: unknown): asserts input is CreateWorkbenchViewHostInput {
	const record = readExactInput(input, 'View host input', [
		'management',
		'locale',
		'colorScheme',
		'notify',
		'confirm',
		'navigation',
		'document',
	])
	if (typeof record.notify !== 'function' || typeof record.confirm !== 'function') {
		throw new TypeError('[workbench/federation] View host notify and confirm must be functions')
	}
	if (record.navigation !== undefined) {
		const navigation = record.navigation as Partial<WorkbenchNavigation>
		if (
			!navigation ||
			typeof navigation !== 'object' ||
			typeof navigation.navigate !== 'function' ||
			typeof navigation.openDocument !== 'function'
		) {
			throw new TypeError('[workbench/federation] View host navigation bindings are invalid')
		}
	}
	if (record.document !== undefined) {
		const document = record.document as Partial<WorkbenchHostDocumentBindings>
		if (
			!document ||
			typeof document !== 'object' ||
			typeof document.setDirty !== 'function' ||
			typeof document.setTitle !== 'function' ||
			typeof document.reset !== 'function'
		) {
			throw new TypeError('[workbench/federation] View host document bindings are invalid')
		}
	}
}

function normalizeConfirm(input: unknown): WorkbenchConfirmInput {
	const record = readExactInput(input, 'confirmation', [
		'title',
		'message',
		'confirmLabel',
		'cancelLabel',
		'tone',
	])
	if (record.tone !== undefined && record.tone !== 'default' && record.tone !== 'danger') {
		throw new TypeError('[workbench/federation] confirmation tone is invalid')
	}
	return Object.freeze({
		...(record.title === undefined
			? {}
			: { title: readRequiredText(record.title, 'confirmation title', 256) }),
		message: readRequiredText(record.message, 'confirmation message', 4_096),
		...(record.confirmLabel === undefined
			? {}
			: {
					confirmLabel: readRequiredText(record.confirmLabel, 'confirmation confirmLabel', 128),
				}),
		...(record.cancelLabel === undefined
			? {}
			: {
					cancelLabel: readRequiredText(record.cancelLabel, 'confirmation cancelLabel', 128),
				}),
		...(record.tone === undefined ? {} : { tone: record.tone }),
	}) as WorkbenchConfirmInput
}

function readExactInput(
	input: unknown,
	label: string,
	allowed: readonly string[],
): Record<string, unknown> {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError(`[workbench/federation] ${label} must be an object`)
	}
	const record = input as Record<string, unknown>
	const extra = Object.keys(record).find((key) => !allowed.includes(key))
	if (extra !== undefined) {
		throw new TypeError(`[workbench/federation] ${label} includes unsupported field ${extra}`)
	}
	return record
}

function readRequiredText(input: unknown, label: string, max: number): string {
	if (typeof input !== 'string' || input.length === 0 || input.length > max) {
		throw new TypeError(`[workbench/federation] ${label} is invalid`)
	}
	return input
}

function combineFailures(first: unknown, second: unknown): unknown {
	return first === undefined
		? second
		: new AggregateError([first, second], 'Workbench cleanup failed')
}
