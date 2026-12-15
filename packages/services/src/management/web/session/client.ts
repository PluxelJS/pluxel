import { parseRuntimeLogoutResult } from './validation'
import { newWebSocketRpcSession, type RpcStub, type RpcTarget } from 'capnweb'
import type { ScriptControlTarget } from '@pluxel/host/script-control'
import { providerStepSnapshot } from '../../services/management-access/authentication'
import type { ManagementAuthenticationProviderStep } from '../../services/management-access/types'
import { MANAGEMENT_ACCESS_COOKIE_COMMIT_PATH } from '../../services/management-access/transport'
import {
	RUNTIME_SESSION_PATH,
	type RuntimeLogoutResult,
	type RuntimeAuthenticationTarget,
	type RuntimeManagementTarget,
	type RuntimeSessionObserver,
	type RuntimeSessionRoot,
} from './protocol'

export type RuntimeClientBootstrap<TWorkbench extends RpcTarget = RpcTarget> =
	| Readonly<{
			kind: 'authentication-required'
			profile: 2
			authentication: RpcStub<RuntimeAuthenticationTarget>
	  }>
	| Readonly<{
			kind: 'management'
			profile: 2
			management: RpcStub<RuntimeManagementTarget>
			execution?: RpcStub<ScriptControlTarget>
	  }>
	| Readonly<{
			kind: 'workbench'
			profile: 2
			management: RpcStub<RuntimeManagementTarget>
			workbench: RpcStub<TWorkbench>
			execution?: RpcStub<ScriptControlTarget>
	  }>

type OwnedRuntimeBootstrap<TWorkbench extends RpcTarget = RpcTarget> =
	RuntimeClientBootstrap<TWorkbench> & Disposable

export type RuntimeSessionClientOptions = Readonly<{
	/** Explicit HTTP(S) origin or session WebSocket URL. Omitted uses the current document. */
	endpoint?: string | URL
	/** Carrier injection for native clients, including required Origin or credential headers. */
	webSocket?(url: string): WebSocket
	onBroken?(error: unknown): void
}>

export interface RuntimeSessionClient<TWorkbench extends RpcTarget = RpcTarget> extends Disposable {
	/** Epoch invalidation closes the native RPC graph before notifying this observer. */
	bootstrap(observer: RuntimeSessionObserver): Promise<RuntimeClientBootstrap<TWorkbench>>
	logout(): Promise<RuntimeLogoutResult>
	commitCookie(ticket: string): Promise<void>
	readonly current: RuntimeClientBootstrap<TWorkbench> | undefined
}

/** Creates one non-reconnecting Cap'n Web control session. */
export function createRuntimeSessionClient<TWorkbench extends RpcTarget = RpcTarget>(
	options: RuntimeSessionClientOptions = {},
): RuntimeSessionClient<TWorkbench> {
	return new RuntimeSessionClientImpl<TWorkbench>(options)
}

class RuntimeSessionClientImpl<
	TWorkbench extends RpcTarget,
> implements RuntimeSessionClient<TWorkbench> {
	private readonly root: RpcStub<RuntimeSessionRoot<TWorkbench>>
	private readonly cookieCommitUrl: string
	private owned?: OwnedRuntimeBootstrap<TWorkbench>
	private disposed = false

	constructor(options: RuntimeSessionClientOptions) {
		const endpoint = runtimeSessionUrl(options.endpoint)
		const cookieCommit = new URL(MANAGEMENT_ACCESS_COOKIE_COMMIT_PATH, endpoint)
		cookieCommit.protocol = cookieCommit.protocol === 'wss:' ? 'https:' : 'http:'
		this.cookieCommitUrl = cookieCommit.href
		const socket = (options.webSocket ?? ((url) => new WebSocket(url)))(endpoint)
		this.root = newWebSocketRpcSession<RuntimeSessionRoot<TWorkbench>>(socket)
		if (options.onBroken) this.root.onRpcBroken(options.onBroken)
	}

	get current(): RuntimeClientBootstrap<TWorkbench> | undefined {
		return this.owned
	}

	async bootstrap(observer: RuntimeSessionObserver): Promise<RuntimeClientBootstrap<TWorkbench>> {
		if (this.disposed) throw new Error('Runtime session client is disposed')
		const result = (await this.root.bootstrap((event) => {
			// Child resource owners can release their stubs while reacting to this event.
			// Shut down Capnweb first so those releases cannot use a closing WebSocket.
			if (event.kind === 'epoch-invalidated') this[Symbol.dispose]()
			return observer(event)
		})) as OwnedRuntimeBootstrap<TWorkbench>
		if (this.disposed) {
			result[Symbol.dispose]()
			throw new Error('Runtime session client is disposed')
		}
		try {
			validateBootstrap(result)
		} catch (error) {
			result[Symbol.dispose]()
			throw error
		}
		const previous = this.owned
		this.owned = result
		previous?.[Symbol.dispose]()
		return result
	}

	async logout(): Promise<RuntimeLogoutResult> {
		if (this.disposed) throw new Error('Runtime session client is disposed')
		const result = await this.root.logoutDto()
		const dispose = Object.getOwnPropertyDescriptor(result, Symbol.dispose)?.value
		try {
			if (typeof dispose !== 'function' || !Reflect.deleteProperty(result, Symbol.dispose)) {
				throw new TypeError('Runtime logout result must have a configurable disposer')
			}
			return parseRuntimeLogoutResult(result)
		} finally {
			if (typeof dispose === 'function') dispose.call(result)
		}
	}

	async commitCookie(ticket: string): Promise<void> {
		if (this.disposed) throw new Error('Runtime session client is disposed')
		if (!ticket || ticket.length > 4_096) throw new TypeError('Cookie commit ticket is invalid')
		if (typeof globalThis.fetch !== 'function') {
			throw new TypeError('Cookie commit requires browser fetch')
		}
		const response = await globalThis.fetch(this.cookieCommitUrl, {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ticket }),
		})
		if (response.status !== 204) throw new Error('Cookie commit was rejected')
	}

	[Symbol.dispose](): void {
		if (this.disposed) return
		this.disposed = true
		const owned = this.owned
		this.owned = undefined
		try {
			this.root[Symbol.dispose]()
		} finally {
			owned?.[Symbol.dispose]()
		}
	}
}

function runtimeSessionUrl(endpoint?: string | URL): string {
	if (endpoint === undefined && typeof window === 'undefined') {
		throw new TypeError('Runtime session requires an explicit endpoint outside a browser')
	}
	const base = new URL(endpoint ?? window.location.href)
	if (
		!['http:', 'https:', 'ws:', 'wss:'].includes(base.protocol) ||
		base.username ||
		base.password ||
		(endpoint !== undefined && (base.search || base.hash))
	)
		throw new TypeError(
			'Runtime session endpoint must use HTTP(S) or WebSocket without URL credentials',
		)
	const url = new URL(RUNTIME_SESSION_PATH, base)
	if (endpoint !== undefined && base.pathname !== '/' && base.pathname !== RUNTIME_SESSION_PATH)
		throw new TypeError(`Runtime session endpoint must be an origin or ${RUNTIME_SESSION_PATH}`)
	url.protocol = base.protocol === 'https:' || base.protocol === 'wss:' ? 'wss:' : 'ws:'
	return url.href
}

function validateBootstrap(value: unknown): asserts value is OwnedRuntimeBootstrap {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('Runtime session bootstrap must be an object')
	}
	const input = value as Record<PropertyKey, unknown>
	if (input.profile !== 2 || typeof input[Symbol.dispose] !== 'function') {
		throw new TypeError('Runtime session bootstrap has an invalid profile or lifetime')
	}
	switch (input.kind) {
		case 'authentication-required':
			assertExactKeys(input, ['authentication', 'kind', 'profile'])
			assertTarget(input.authentication, 'authentication')
			return
		case 'management':
			assertExactKeys(
				input,
				[
					'kind',
					'management',
					'profile',
					...(Object.hasOwn(input, 'execution') ? ['execution'] : []),
				].sort(),
			)
			assertTarget(input.management, 'management')
			if (input.execution !== undefined) assertTarget(input.execution, 'execution')
			return
		case 'workbench':
			assertExactKeys(
				input,
				[
					'kind',
					'management',
					'profile',
					'workbench',
					...(Object.hasOwn(input, 'execution') ? ['execution'] : []),
				].sort(),
			)
			assertTarget(input.management, 'management')
			assertTarget(input.workbench, 'workbench')
			if (input.execution !== undefined) assertTarget(input.execution, 'execution')
			return
		default:
			throw new TypeError('Runtime session bootstrap kind is invalid')
	}
}

function assertExactKeys(input: Record<PropertyKey, unknown>, expected: readonly string[]): void {
	const keys = Object.keys(input).sort()
	if (keys.length !== expected.length || expected.some((key, index) => keys[index] !== key)) {
		throw new TypeError('Runtime session bootstrap has an invalid shape')
	}
}

function assertTarget(value: unknown, name: string): void {
	if ((!value || typeof value !== 'object') && typeof value !== 'function') {
		throw new TypeError(`Runtime session ${name} target is invalid`)
	}
}

/** Copy and validate a native authentication response, then release its Cap'n Web payload. */
export async function readRuntimeAuthenticationStep(
	input: PromiseLike<ManagementAuthenticationProviderStep> | ManagementAuthenticationProviderStep,
): Promise<ManagementAuthenticationProviderStep> {
	const raw = await input
	const dispose = Object.getOwnPropertyDescriptor(raw, Symbol.dispose)?.value
	try {
		if (
			dispose !== undefined &&
			(typeof dispose !== 'function' || !Reflect.deleteProperty(raw, Symbol.dispose))
		)
			throw new TypeError('Authentication result has an invalid lifetime')
		return providerStepSnapshot(raw)
	} finally {
		if (typeof dispose === 'function') dispose.call(raw)
	}
}
