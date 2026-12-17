// @vitest-environment jsdom

import {
	parsePluginDefinitionAddress,
	parsePluginNodeAddress,
	type BasePlugin,
	type PluginRef,
} from '@pluxel/core'
import { parseWorkbenchDeclarationIdentity } from '@pluxel/core/federation'
import { act, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RpcTarget, type RpcStub } from 'capnweb'
import { workbench } from '@pluxel/workbench'
import type {
	WorkbenchLayoutEntry,
	WorkbenchFederatedLayoutEntry,
	WorkbenchSessionApi,
} from '@pluxel/workbench/client'
import {
	createWorkbenchViewShell,
	type WorkbenchManagementOperations,
	openWorkbenchFederatedView,
} from '@pluxel/workbench/federation'
import { createWorkbenchBridge } from '@pluxel/workbench/internal/react'

const mf = vi.hoisted(() => ({
	createInstance: vi.fn(),
	registerRemotes: vi.fn(),
	loadRemote: vi.fn(),
}))

vi.mock('@module-federation/runtime', () => ({ createInstance: mf.createInstance }))

interface SettingsApi extends RpcTarget {}

const definition = parsePluginDefinitionAddress({
	entry: { kind: 'package-root', packageName: '@example/settings' },
	exportName: 'SettingsPlugin',
})
const node = parsePluginNodeAddress({ definition, variant: 'default' })
const identity = parseWorkbenchDeclarationIdentity({
	kind: 'view',
	owner: definition,
	key: 'settings',
})
const renderer = './fixtures/settings.tsx'
const SettingsWorkbench = workbench.define({
	owner: { definitionAddress: () => definition } as unknown as PluginRef<BasePlugin>,
	moduleUrl: import.meta.url,
	entries: {
		settings: workbench.view<SettingsApi>({ renderer, placement: { kind: 'tab' } }),
	},
})
const ref = Object.freeze({
	profile: 1 as const,
	producer: 'pluxel_workbench_settings',
	buildRevision: 'build-1',
	manifestUrl: '/__pluxel/runtime/federation/pluxel_workbench_settings/build-1/mf-manifest.json',
	expose: './views/settings' as const,
	descriptor: identity,
})
const entry: WorkbenchLayoutEntry = Object.freeze({
	descriptor: identity as Extract<typeof identity, { kind: 'view' }>,
	target: Object.freeze({ node, displayName: 'Settings' }),
	renderer: node,
	definitionRevisions: Object.freeze({ target: 1, renderer: 1 }),
	placement: SettingsWorkbench.settings.placement,
	federatedViewRef: ref,
})

const stateKey = Symbol.for('pluxel.workbench.federation.profile1')

beforeEach(() => {
	delete (globalThis as typeof globalThis & Record<PropertyKey, unknown>)[stateKey]
	mf.createInstance.mockReset().mockReturnValue({
		registerRemotes: mf.registerRemotes,
		loadRemote: mf.loadRemote,
	})
	mf.registerRemotes.mockReset()
	mf.loadRemote.mockReset()
})

describe('Workbench Federation activation', () => {
	it('uses one immutable remote and destroys Bridge before host and RPC ownership', async () => {
		const order: string[] = []
		function Renderer() {
			useEffect(() => () => void order.push('bridge'), [])
			return <p>federated</p>
		}
		const provider = createWorkbenchBridge(identity, Renderer)
		mf.loadRemote.mockResolvedValue({ default: provider })
		const disposeResult = vi.fn(() => order.push('rpc'))
		const session = {
			openEntry: vi.fn().mockResolvedValue({
				ok: true,
				value: {
					kind: 'local',
					api: { [Symbol.dispose]() {} },
					params: {},
					federatedViewRef: ref,
				},
				[Symbol.dispose]: disposeResult,
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify() {},
			confirm: async () => true,
			document: {
				params: {},
				setDirty(dirty) {
					if (!dirty) order.push('dirty')
				},
				setTitle() {},
				reset() {
					order.push('host')
				},
			},
		})
		const dom = document.createElement('div')

		let opened: Awaited<ReturnType<typeof openWorkbenchFederatedView>> | undefined
		await act(async () => {
			opened = await openWorkbenchFederatedView({
				session,
				entry,
				layoutRevision: 1,
				dom,
				host,
			})
		})
		if (!opened) throw new Error('activation did not settle')
		expect(opened.ok).toBe(true)
		if (!opened.ok) throw new Error('expected activation')
		expect(dom.textContent).toBe('federated')
		expect(mf.registerRemotes).toHaveBeenCalledWith([
			{ name: ref.producer, entry: ref.manifestUrl, type: 'module' },
		])
		expect(mf.loadRemote).toHaveBeenCalledWith('pluxel_workbench_settings/views/settings', {
			from: 'runtime',
		})
		expect(mf.registerRemotes.mock.calls[0]?.[1]).toBeUndefined()

		const view = opened.view
		act(() => view[Symbol.dispose]())
		expect(order).toEqual(['bridge', 'dirty', 'host', 'rpc'])
		expect(disposeResult).toHaveBeenCalledTimes(1)

		const options = mf.createInstance.mock.calls[0]?.[0] as {
			name: string
			shareStrategy: string
			shared: Record<string, unknown>
			plugins: unknown[]
		}
		expect(options.name).toBe('pluxel_workbench_profile1')
		expect(options.shareStrategy).toBe('loaded-first')
		expect(Object.keys(options.shared).sort()).toEqual(
			[
				'@mantine/core',
				'@mantine/hooks',
				'@module-federation/bridge-react',
				'@pluxel/workbench/internal/react',
				'@pluxel/workbench',
				'@pluxel/workbench/client',
				'@pluxel/workbench/mantine',
				'@pluxel/workbench/react',
				'react',
				'react-dom',
				'react-dom/client',
				'react/jsx-dev-runtime',
				'react/jsx-runtime',
			].sort(),
		)
		expect(options.plugins).toHaveLength(1)
	})

	it('does not force-replace a producer revision inside one document', async () => {
		const provider = createWorkbenchBridge(identity, () => null)
		mf.loadRemote.mockResolvedValue({ default: provider })
		const resultDisposers: Array<ReturnType<typeof vi.fn>> = []
		const changedRef = Object.freeze({
			...ref,
			buildRevision: 'build-2',
			manifestUrl:
				'/__pluxel/runtime/federation/pluxel_workbench_settings/build-2/mf-manifest.json',
		})
		const session = {
			openEntry: vi.fn().mockImplementation(async () => {
				const dispose = vi.fn()
				resultDisposers.push(dispose)
				const currentRef = resultDisposers.length === 1 ? ref : changedRef
				return {
					ok: true,
					value: {
						kind: 'local',
						api: { [Symbol.dispose]() {} },
						params: {},
						federatedViewRef: currentRef,
					},
					[Symbol.dispose]: dispose,
				}
			}),
		} as unknown as RpcStub<WorkbenchSessionApi>
		const createHost = () =>
			createWorkbenchViewShell({
				locale: 'en',
				colorScheme: 'light',
				notify() {},
				confirm: async () => true,
			})

		const first = await openWorkbenchFederatedView({
			session,
			entry,
			layoutRevision: 1,
			dom: document.createElement('div'),
			host: createHost(),
		})
		expect(first.ok).toBe(true)
		if (first.ok) first.view[Symbol.dispose]()

		const changedEntry = {
			...entry,
			federatedViewRef: changedRef,
		} satisfies WorkbenchFederatedLayoutEntry
		await expect(
			openWorkbenchFederatedView({
				session,
				entry: changedEntry,
				layoutRevision: 2,
				dom: document.createElement('div'),
				host: createHost(),
			}),
		).rejects.toThrow('changed revision inside one document')
		expect(mf.registerRemotes).toHaveBeenCalledTimes(1)
		expect(resultDisposers[1]).toHaveBeenCalledTimes(1)
	})

	it('closes the per-open host when openEntry rejects before returning a result', async () => {
		const reset = vi.fn()
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify() {},
			confirm: async () => true,
			document: {
				params: {},
				setDirty() {},
				setTitle() {},
				reset,
			},
		})
		const session = {
			openEntry: vi.fn().mockRejectedValue(new Error('socket closed')),
		} as unknown as RpcStub<WorkbenchSessionApi>

		await expect(
			openWorkbenchFederatedView({
				session,
				entry,
				layoutRevision: 1,
				dom: document.createElement('div'),
				host,
			}),
		).rejects.toThrow('socket closed')
		expect(host.active).toBe(false)
		expect(reset).toHaveBeenCalledTimes(1)
	})

	it('releases a late RPC result when its host closes during activation', async () => {
		let resolveOpen!: (value: unknown) => void
		const disposeResult = vi.fn()
		const session = {
			openEntry: vi.fn().mockReturnValue(
				new Promise((resolve) => {
					resolveOpen = resolve
				}),
			),
		} as unknown as RpcStub<WorkbenchSessionApi>
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify() {},
			confirm: async () => true,
		})
		const opening = openWorkbenchFederatedView({
			session,
			entry,
			layoutRevision: 1,
			dom: document.createElement('div'),
			host,
		})

		host[Symbol.dispose]()
		resolveOpen({
			ok: true,
			value: {
				kind: 'local',
				api: { [Symbol.dispose]() {} },
				params: {},
				federatedViewRef: ref,
			},
			[Symbol.dispose]: disposeResult,
		})

		await expect(opening).rejects.toThrow('host closed during activation')
		await expect(opening).rejects.toMatchObject({ code: 'workbench_renderer_closed' })
		expect(disposeResult).toHaveBeenCalledTimes(1)
		expect(mf.loadRemote).not.toHaveBeenCalled()
	})

	it('validates renderer-to-host notification and confirmation input', async () => {
		const notify = vi.fn()
		const confirm = vi.fn(async () => true)
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify,
			confirm,
		})
		expect(host.facade.locale).toBe('en')
		host.updateAppearance({ locale: 'zh-HK', colorScheme: 'dark' })
		expect(host.facade.locale).toBe('zh-HK')
		expect(host.facade.colorScheme).toBe('dark')

		expect(() => host.facade.notify({ message: '' })).toThrow('notification message is invalid')
		expect(() => host.facade.notify({ message: 'hello', compatibility: true } as never)).toThrow(
			'unsupported field compatibility',
		)
		expect(() => host.facade.confirm({ message: 'continue?', tone: 'urgent' } as never)).toThrow(
			'confirmation tone is invalid',
		)
		expect(notify).not.toHaveBeenCalled()
		expect(confirm).not.toHaveBeenCalled()
		host.facade.notify({ message: 'saved', tone: 'success' })
		await expect(host.facade.confirm({ message: 'continue?', tone: 'danger' })).resolves.toBe(true)
		expect(notify).toHaveBeenCalledWith({ message: 'saved', tone: 'success' })
		expect(confirm).toHaveBeenCalledWith({ message: 'continue?', tone: 'danger' })
	})

	it('rejects malformed Shell bindings and confirmation results', async () => {
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify() {},
			confirm: async () => 'yes' as never,
		})
		await expect(host.facade.confirm({ message: 'continue?' })).rejects.toThrow(
			'confirm result must be boolean',
		)
	})

	it('treats document.setDirty(false) after host close as an idempotent cleanup no-op while still rejecting setDirty(true)', () => {
		const setDirty = vi.fn()
		const host = createWorkbenchViewShell({
			locale: 'en',
			colorScheme: 'light',
			notify() {},
			confirm: async () => true,
			document: {
				params: {},
				setDirty,
				setTitle() {},
				reset() {},
			},
		})
		host.facade.document!.setDirty(true)
		host[Symbol.dispose]()
		expect(setDirty).toHaveBeenLastCalledWith(false)
		expect(() => host.facade.document!.setDirty(false)).not.toThrow()
		expect(() => host.facade.document!.setDirty(true)).toThrow('Workbench View host closed')
	})
})

it('borrows management operations only for the opened View lifetime', async () => {
	let finish!: (value: { publicKey: string }) => void
	const pending = new Promise<{ publicKey: string }>((resolve) => {
		finish = resolve
	})
	const ensureHostKey = vi.fn(() => pending)
	const sessionDispose = vi.fn()
	const unused = new Proxy({}, { get: () => vi.fn() })
	const management = {
		describe: vi.fn(),
		catalog: unused,
		plugins: unused,
		dependencies: unused,
		forks: unused,
		logging: unused,
		security: {
			readOverview: vi.fn(),
			listEvents: vi.fn(),
			vault: {
				scopes: vi.fn(async () => []),
				metadata: vi.fn(),
				unlock: vi.fn(),
				ensureHostKey,
				generateVaultDeployKey: vi.fn(),
				setDeployRecipients: vi.fn(),
				rotateDataKey: vi.fn(),
				rotateHostKey: vi.fn(),
				provision: vi.fn(),
			},
		},
		[Symbol.dispose]: sessionDispose,
		config: unused,
		policy: unused,
	} as unknown as WorkbenchManagementOperations
	const host = createWorkbenchViewShell({
		locale: 'en',
		colorScheme: 'light',
		notify() {},
		confirm: async () => true,
		management,
	})
	const cached = host.facade.management!.security.vault
	expect(host.facade.management!.config).not.toHaveProperty('follow')
	const configValidate = host.facade.management!.config.validate
	const policyPatch = host.facade.management!.policy.patch
	const detached = cached.ensureHostKey
	const accepted = detached()
	expect(accepted).toBe(pending)
	host[Symbol.dispose]()
	expect(() => cached.ensureHostKey()).toThrow(/closed/i)
	expect(() => detached()).toThrow(/closed/i)
	expect(() => configValidate({} as never, {})).toThrow(/closed/i)
	expect(() => policyPatch({})).toThrow(/closed/i)
	finish({ publicKey: 'age1-example' })
	await expect(accepted).resolves.toEqual({ publicKey: 'age1-example' })
	expect(ensureHostKey).toHaveBeenCalledTimes(1)
	expect(sessionDispose).not.toHaveBeenCalled()
	const withoutManagement = createWorkbenchViewShell({
		locale: 'en',
		colorScheme: 'light',
		notify() {},
		confirm: async () => true,
	})
	expect(withoutManagement.facade.management).toBeNull()
	withoutManagement[Symbol.dispose]()
})
