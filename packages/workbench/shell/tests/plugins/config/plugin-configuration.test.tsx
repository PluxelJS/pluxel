// @vitest-environment jsdom

import { EditorView } from '@codemirror/view'
import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type { ConfigPresentationResult, ConfigResult } from '@pluxel/services/management/client'
import { RuntimeManagementClientProvider } from '@pluxel/services/management/react'
import { Workbench } from '@worksplit/react'
import { useQuery } from '@tanstack/react-query'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { extractFormFields } from 'valibot-form'
import * as v from 'valibot'
import { AppLocaleProvider, useAppLocale } from '../../../src/app/frames/AppLocaleProvider'
import { managementQueryKeys, ManagementQueryProvider } from '../../../src/app/managementQuery'
import * as notifyBridge from '../../../src/app/notifications/notifyBridge'
import { ConfigYamlEditor } from '../../../src/app/plugins/config/ConfigYamlEditor'
import { ConfigForm } from '../../../src/app/plugins/config/ConfigForm'
import type { PluginConfigSnapshot } from '../../../src/app/plugins/config/usePluginConfig'
import { WorkspaceSession } from '../../../src/app/workbench/session'
import type { RuntimeManagementClient } from '../../../src/runtime'
import { buildPluginDetailHref } from '../../../src/workbench/paths'
import { controlCatalog, controlStatus } from '../../fixtures/plugin-controls'
import { configSnapshot, savedConfig } from './fixtures'
import {
	openDocument,
	prepareNativeWorkbenchDom,
	WorkspaceProviders,
} from '../../fixtures/native-workbench'

vi.mock('../../../src/workbench/runtime', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../src/workbench/runtime')>()),
	useWorkbenchTabs: () => ({ entries: [], snapshot: {} }),
}))

const owner: PluginNodeAddress = {
	definition: {
		entry: { kind: 'package-root', packageName: '@fixture/alerts' },
		exportName: 'Alerts',
	},
	variant: 'fork',
	forkId: 'night-shift',
}
const fields = extractFormFields(v.object({ destination: v.string() }))
const sections = [
	{ path: [], fieldName: 'config', fields },
	{
		path: ['delivery'],
		fieldName: 'delivery',
		fields: extractFormFields(v.object({ urgent: v.boolean() })),
	},
]
const initial = { destination: 'on-call', delivery: { urgent: false, channelId: 34 } }
const snapshot = configSnapshot(initial, {
	effectiveInput: { ...initial, destination: 'deployment-default' },
})

const cleanups: Array<() => void | Promise<void>> = []
beforeEach(prepareNativeWorkbenchDom)
afterEach(async () => {
	await act(async () => {
		for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
	})
	document.body.replaceChildren()
	localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

function surface(config: Partial<RuntimeManagementClient['config']>) {
	const status = controlStatus(owner)
	const client = {
		config: { validate: async () => configSnapshot({}), ...config },
		catalog: { snapshot: async () => controlCatalog([status]) },
		dependencies: { graph: async () => ({ nodes: [{ status, effective: true }], edges: [] }) },
		security: { vault: { scopes: async () => [] } },
	} as unknown as RuntimeManagementClient
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	cleanups.push(() => root.unmount())
	return {
		container,
		render: (content: ReactNode) =>
			act(async () => {
				root.render(
					<RuntimeManagementClientProvider client={client}>
						<ManagementQueryProvider>{content}</ManagementQueryProvider>
					</RuntimeManagementClientProvider>,
				)
			}),
	}
}

function input(scope: ParentNode, name = 'destination') {
	const control = scope.querySelector<HTMLInputElement>(`input[name="${name}"]`)
	if (!control) throw new Error(`Missing configuration field ${name}`)
	return control
}

function managedRadio(scope: ParentNode, name: string, value: string) {
	const control = scope.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)
	if (!control) throw new Error(`Missing boolean choice ${name}: ${value}`)
	return control
}

async function edit(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(
			control,
			value,
		)
		control.dispatchEvent(new Event('input', { bubbles: true }))
		control.dispatchEvent(new Event('change', { bubbles: true }))
	})
}

function button(scope: ParentNode, label: string) {
	const control = [...scope.querySelectorAll('button')].find(
		(node) => node.textContent?.trim() === label,
	)
	if (!control) throw new Error(`Missing ${label} control`)
	return control
}

function click(scope: ParentNode, label: string) {
	return act(async () => button(scope, label).click())
}

function showConfig(value: PluginConfigSnapshot, split = false) {
	return (
		<MantineProvider env="test">
			<ConfigForm
				owner={owner}
				displayName="Alerts"
				snapshot={value}
				sections={split ? sections : sections.slice(0, 1)}
			/>
		</MantineProvider>
	)
}

function invalidConfig(message: string): Extract<ConfigResult, { code: 'validation_failed' }> {
	return {
		ok: false,
		code: 'validation_failed',
		state: 'unchanged',
		message,
		readonly: false,
		mode: snapshot.mode,
		managedInput: snapshot.managedInput,
		effectiveInput: snapshot.effectiveInput,
		sources: [],
		shadowedPaths: [],
		secrets: [],
		managedRevision: snapshot.managedRevision,
		errors: { _root: { destination: [{ path: ['destination'], message }] } },
	}
}

function saveButton(container: HTMLElement) {
	const control = [...container.querySelectorAll<HTMLButtonElement>('button')].find((node) => {
		const text = node.textContent?.trim() ?? ''
		return text === '保存' || /^保存 \(\d+\)$/.test(text)
	})
	if (!control) throw new Error('Missing 保存 control')
	return control
}

async function clickSave(container: HTMLElement) {
	await act(async () => saveButton(container).click())
}

async function clickMoreMenuItem(container: HTMLElement, label: string) {
	const trigger = container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')
	if (!trigger) throw new Error('Missing 更多操作 trigger')
	await act(async () => trigger.click())
	const item = await vi.waitFor(() => {
		const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
			(node) => node.textContent?.trim() === label,
		)
		if (!found) throw new Error(`Missing menuitem ${label}`)
		return found
	})
	await act(async () => item.click())
}

it('submits only editable changes to the selected fork and keeps input while the operator corrects a rejected field', async () => {
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValueOnce(invalidConfig('Unknown destination'))
		.mockResolvedValueOnce(
			savedConfig({ destination: 'dispatch', delivery: { urgent: true, channelId: 34 } }),
		)
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot, true))
	const destination = input(container)
	const urgent = managedRadio(container, 'urgent', 'on')
	expect(destination.value).toBe('on-call')
	await edit(destination, 'spelling-error')
	await act(async () => urgent.click())
	await clickSave(container)
	expect(container.textContent).toContain('Unknown destination')
	expect(destination.value).toBe('spelling-error')
	expect(urgent.checked).toBe(true)

	await edit(destination, 'dispatch')
	await clickSave(container)
	expect(patch).toHaveBeenLastCalledWith(
		owner,
		{
			set: { destination: 'dispatch', delivery: { urgent: true } },
		},
		{ expectedManagedRevision: 'config:initial' },
	)
	expect(saveButton(container).disabled).toBe(true)
})

it('keeps a dirty section until its own native submit can use the preceding write revision', async () => {
	const pending = Promise.withResolvers<ConfigResult>()
	const saved = { ...initial, destination: 'dispatch' }
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(savedConfig({ ...saved, delivery: { ...saved.delivery, urgent: true } }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot, true))
	const destination = input(container)
	const urgent = managedRadio(container, 'urgent', 'on')
	await edit(destination, 'dispatch')
	await act(async () => urgent.click())
	const submit = (field: HTMLInputElement) =>
		field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	await act(async () => {
		submit(destination)
		submit(urgent)
	})
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{
			set: { destination: 'dispatch' },
		},
		{ expectedManagedRevision: 'config:initial' },
	)
	await act(async () => pending.resolve(savedConfig(saved)))
	expect(urgent.checked).toBe(true)
	expect(container.textContent).toContain('待保存 1')
	await act(async () => submit(urgent))
	expect(patch).toHaveBeenNthCalledWith(
		2,
		owner,
		{
			set: { delivery: { urgent: true } },
		},
		{ expectedManagedRevision: 'config:saved' },
	)
})

it('saves just the active section with Mod+S and all modified sections with Mod+Shift+S', async () => {
	const first = { ...initial, destination: 'dispatch' }
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValueOnce(savedConfig(first))
		.mockResolvedValueOnce(savedConfig({ destination: 'backup', delivery: { urgent: true } }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot, true))
	const destination = input(container)
	const urgent = managedRadio(container, 'urgent', 'on')
	const shortcut = (shiftKey: boolean) =>
		act(async () => {
			destination.focus()
			destination.dispatchEvent(
				new KeyboardEvent('keydown', {
					key: shiftKey ? 'S' : 's',
					ctrlKey: true,
					shiftKey,
					bubbles: true,
					cancelable: true,
				}),
			)
		})
	await edit(destination, 'dispatch')
	await act(async () => urgent.click())
	expect(saveButton(container).title).toContain('全部保存')
	await shortcut(false)
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{ set: { destination: 'dispatch' } },
		{ expectedManagedRevision: 'config:initial' },
	)
	expect(urgent.checked).toBe(true)
	expect(container.textContent).toContain('待保存 1')
	await shortcut(false)
	expect(patch).toHaveBeenCalledOnce()
	await edit(destination, 'backup')
	await shortcut(true)
	expect(patch).toHaveBeenNthCalledWith(
		2,
		owner,
		{ set: { destination: 'backup', delivery: { urgent: true } } },
		{ expectedManagedRevision: 'config:saved' },
	)
	expect(saveButton(container).disabled).toBe(true)
})

it('does not apply validation errors from a submitted value after the operator has already corrected it', async () => {
	const pending = Promise.withResolvers<ConfigResult>()
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(savedConfig({ ...initial, destination: 'corrected' }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot, true))
	await edit(input(container), 'mistake')
	await clickSave(container)
	expect(patch).toHaveBeenCalledOnce()
	await edit(input(container), 'corrected')
	await act(async () => pending.resolve(invalidConfig('Earlier validation failure')))
	expect(container.textContent).not.toContain('Earlier validation failure')
	expect(input(container).value).toBe('corrected')
	await vi.waitFor(() => expect(saveButton(container).disabled).toBe(false))
	await clickSave(container)
	expect(patch).toHaveBeenNthCalledWith(
		2,
		owner,
		{ set: { destination: 'corrected' } },
		{ expectedManagedRevision: 'config:initial' },
	)
})

it('lets an operator repair a stored invalid input, while a readonly owner admits no submission', async () => {
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>(async () =>
		savedConfig({ destination: 'dispatch' }),
	)
	const { container, render } = surface({ patch })
	const invalid = invalidConfig('Saved destination is unavailable')
	await render(showConfig({ ...invalid, readonly: true }))
	const destination = input(container)
	expect(destination.matches(':disabled')).toBe(true)
	await act(async () =>
		destination.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
	)
	expect(patch).not.toHaveBeenCalled()
	await render(showConfig(invalid))
	expect(container.textContent).toContain('Saved destination is unavailable')
	await edit(input(container), 'dispatch')
	await act(async () => {
		destination.focus()
		destination.dispatchEvent(
			new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }),
		)
	})
	expect(patch).toHaveBeenCalledOnce()
	expect(button(container, '保存').disabled).toBe(true)
})

it('keeps the confirmed save when the plugin read model fails to refresh', async () => {
	const refresh = vi.fn().mockResolvedValueOnce([]).mockRejectedValue(new Error('Disconnected'))
	function PluginOverview() {
		useQuery({ queryKey: managementQueryKeys.pluginOverview(), queryFn: refresh })
		return null
	}
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>(async () =>
		savedConfig({ ...initial, destination: 'dispatch' }),
	)
	const notice = vi.spyOn(notifyBridge, 'notifyAndRecord')
	const { container, render } = surface({ patch })
	await render(
		<>
			<PluginOverview />
			{showConfig(snapshot)}
		</>,
	)
	await edit(input(container), 'dispatch')
	await click(container, '保存')
	await vi.waitFor(() =>
		expect(notice).toHaveBeenCalledWith(expect.objectContaining({ title: '配置已保存' })),
	)
	expect(refresh).toHaveBeenCalledTimes(2)
	expect(input(container).value).toBe('dispatch')
	expect(button(container, '保存').disabled).toBe(true)
})

it('retains a dirty draft and its revision when another editor saves first', async () => {
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>(async () => ({
		ok: false,
		code: 'revision_conflict',
		state: 'unchanged',
		message: 'Reload required',
		managedRevision: 'config:external',
	}))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot))
	await edit(input(container), 'draft')
	await render(
		showConfig(configSnapshot({ destination: 'external' }, { managedRevision: 'config:external' })),
	)
	await click(container, '保存')
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{
			set: { destination: 'draft' },
		},
		{ expectedManagedRevision: 'config:initial' },
	)
	expect(input(container).value).toBe('draft')
	expect(button(container, '保存').disabled).toBe(false)
})

it('adopts an external value when its draft is reverted while another section keeps its edit revision', async () => {
	const external = configSnapshot(
		{ ...initial, destination: 'external' },
		{ managedRevision: 'config:external' },
	)
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValueOnce({
			ok: false,
			code: 'revision_conflict',
			state: 'unchanged',
			message: 'Reload required',
			managedRevision: external.managedRevision,
		})
		.mockResolvedValueOnce(savedConfig({ ...initial, destination: 'next' }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot, true))
	await edit(input(container), 'temporary')
	await act(async () => managedRadio(container, 'urgent', 'on').click())
	await render(showConfig(external, true))
	await edit(input(container), initial.destination)
	expect(input(container).value).toBe('external')
	expect(saveButton(container).disabled).toBe(false)
	expect(container.textContent).toContain('待保存 1')
	await clickSave(container)
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{ set: { delivery: { urgent: true } } },
		{ expectedManagedRevision: snapshot.managedRevision },
	)
	await act(async () => managedRadio(container, 'urgent', 'off').click())
	expect(saveButton(container).disabled).toBe(true)
	await edit(input(container), 'next')
	await clickSave(container)
	expect(patch).toHaveBeenLastCalledWith(
		owner,
		{ set: { destination: 'next' } },
		{ expectedManagedRevision: external.managedRevision },
	)
})

it('keeps an edit back to the old baseline while its replacement is being saved', async () => {
	const pending = Promise.withResolvers<ConfigResult>()
	const receipt = savedConfig({ ...initial, destination: 'accepted' })
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(savedConfig(initial, { managedRevision: 'config:again' }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot))
	await edit(input(container), 'accepted')
	await click(container, '保存')
	await edit(input(container), initial.destination)
	await render(showConfig(receipt))
	expect(input(container).value).toBe(initial.destination)
	await act(async () => pending.resolve(receipt))
	expect(input(container).value).toBe(initial.destination)
	expect(button(container, '保存').disabled).toBe(false)
	await click(container, '保存')
	expect(patch).toHaveBeenLastCalledWith(
		owner,
		{ set: { destination: initial.destination } },
		{ expectedManagedRevision: receipt.managedRevision },
	)
	expect(button(container, '保存').disabled).toBe(true)
})

it('keeps record row moves local while persisting edits to their original keys', async () => {
	const recordFields = extractFormFields(v.object({ labels: v.record(v.string(), v.string()) }))
	const labels = { first: 'alpha', second: 'beta' }
	const changed = { first: 'alpha', second: 'new beta' }
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValue(savedConfig({ labels: changed }))
	const { container, render } = surface({ patch })
	await render(
		<MantineProvider env="test">
			<ConfigForm
				owner={owner}
				displayName="Labels"
				snapshot={configSnapshot({ labels })}
				sections={[{ path: [], fieldName: 'config', fields: recordFields }]}
			/>
		</MantineProvider>,
	)
	const rowValues = () =>
		[...container.querySelectorAll<HTMLInputElement>('input[name^="labels."]')].map(
			(element) => element.value,
		)
	expect(rowValues()).toEqual(['alpha', 'beta'])
	await act(async () =>
		container.querySelectorAll<HTMLButtonElement>('button[aria-label="上移"]')[1]!.click(),
	)
	expect(rowValues()).toEqual(['beta', 'alpha'])
	expect(button(container, '保存').disabled).toBe(true)
	expect(patch).not.toHaveBeenCalled()
	await edit(input(container, 'labels.second'), 'new beta')
	await click(container, '保存')
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{ remove: [['labels']], set: { labels: changed } },
		{ expectedManagedRevision: snapshot.managedRevision },
	)
})

it('restores inheritance for visible settings without copying the effective value into the editor', async () => {
	const reset = vi.fn<RuntimeManagementClient['config']['reset']>(async () =>
		savedConfig(
			{ delivery: initial.delivery },
			{ effectiveInput: { destination: 'deployment-default' } },
		),
	)
	const { container, render } = surface({ reset })
	await render(showConfig(snapshot))
	await clickMoreMenuItem(container, '恢复继承')
	expect(reset).toHaveBeenCalledExactlyOnceWith(owner, [['destination']], {
		expectedManagedRevision: 'config:initial',
	})
	expect(input(container).value).toBe('')
	expect(saveButton(container).disabled).toBe(true)
})

it('shows inherited, shadowed off, and inherited again for a managed boolean', async () => {
	const managerFields = extractFormFields(
		v.object({
			ignoreScripts: v.pipe(v.optional(v.boolean(), true), v.title('Ignore dependency scripts')),
			minimumReleaseAgeMinutes: v.optional(v.number(), 1440),
		}),
	)
	const managed = { minimumReleaseAgeMinutes: 90 }
	const effective = { ...managed, ignoreScripts: true }
	const origin = {
		mode: 'declared-first' as const,
		effectiveInput: effective,
		config: effective,
		sources: [{ kind: 'declaration' as const, owner, path: ['ignoreScripts'], readonly: false }],
	}
	const managerBefore = configSnapshot(managed, origin)
	const off = savedConfig(
		{ ...managed, ignoreScripts: false },
		{
			...origin,
			shadowedPaths: [['ignoreScripts']],
			secrets: [],
		},
	)
	const inherited = savedConfig(managed, { ...origin, managedRevision: 'config:inherited' })
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValueOnce(off)
		.mockResolvedValueOnce(inherited)
	const { container, render } = surface({ patch })
	const show = (managerSnapshot: PluginConfigSnapshot) => (
		<MantineProvider env="test">
			<ConfigForm
				owner={owner}
				displayName="Package Manager"
				snapshot={managerSnapshot}
				sections={[{ path: [], fieldName: 'config', fields: managerFields }]}
			/>
		</MantineProvider>
	)
	const choice = (value: 'inherit' | 'off') => managedRadio(container, 'ignoreScripts', value)
	await render(show(managerBefore))
	expect(choice('inherit').checked).toBe(true)
	await act(async () => choice('off').click())
	await click(container, '保存')
	expect(patch).toHaveBeenNthCalledWith(
		1,
		owner,
		{
			set: { ignoreScripts: false },
		},
		{ expectedManagedRevision: managerBefore.managedRevision },
	)
	await render(show(off))
	expect(choice('off').checked).toBe(true)
	expect(container.textContent).toContain('部分保存值被应用声明覆盖')
	expect(container.textContent).toContain('当前生效值来自应用声明')
	expect(container.textContent).toContain('当前有效输入：true')
	await act(async () => choice('inherit').click())
	await click(container, '保存')
	expect(patch).toHaveBeenNthCalledWith(
		2,
		owner,
		{
			remove: [['ignoreScripts']],
		},
		{ expectedManagedRevision: off.managedRevision },
	)
	await render(show(inherited))
	expect(choice('inherit').checked).toBe(true)
	expect(input(container, 'minimumReleaseAgeMinutes').value).toBe('90')
})

it.each([null, {}])(
	'restores an explicitly saved %j from the active section only',
	async (opts) => {
		const featureFields = extractFormFields(
			v.object({
				opts: v.optional(v.nullable(v.object({ tag: v.optional(v.string()) }))),
				opaqueRows: v.array(v.object({ value: v.unknown() })),
			}),
		)
		const unchanged = {
			feature: { opaqueRows: [{ value: { future: 'saved' } }] },
			other: 'keep',
		}
		const reset = vi
			.fn<RuntimeManagementClient['config']['reset']>()
			.mockResolvedValue(savedConfig(unchanged))
		const { container, render } = surface({ reset })
		await render(
			<MantineProvider env="test">
				<ConfigForm
					owner={owner}
					displayName="Alerts"
					snapshot={configSnapshot({ ...unchanged, feature: { ...unchanged.feature, opts } })}
					sections={[{ path: ['feature'], fieldName: 'settings', fields: featureFields }]}
				/>
			</MantineProvider>,
		)
		expect(container.textContent).toContain('无法编辑的子项')
		await clickMoreMenuItem(container, '恢复继承')
		expect(reset).toHaveBeenCalledExactlyOnceWith(owner, [['feature', 'opts']], {
			expectedManagedRevision: 'config:initial',
		})
	},
)

it('attaches a Part issue to its own occurrence and summarizes a literal path once', async () => {
	const partFields = extractFormFields(
		v.object({ connections: v.array(v.object({ host: v.string() })) }),
	)
	const partSections = ['east', 'west'].map((part) => ({
		path: [part],
		fieldName: 'settings',
		fields: partFields,
	}))
	const saved = {
		east: { connections: [{ host: 'east' }] },
		west: { connections: [{ host: 'west' }] },
	}
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>().mockResolvedValue({
		...invalidConfig('Invalid configuration'),
		errors: {
			west: {
				connections: [
					{ path: ['west', 'connections', 0, 'host'], message: 'West host is invalid' },
					{ path: ['west', 'connections', '0', 'host'], message: 'Literal key is invalid' },
				],
			},
		},
	})
	const { container, render } = surface({ patch })
	await render(
		<MantineProvider env="test">
			<ConfigForm
				owner={owner}
				displayName="Alerts"
				snapshot={configSnapshot(saved)}
				sections={partSections}
			/>
		</MantineProvider>,
	)
	const [east, west] = container.querySelectorAll<HTMLInputElement>(
		'input[name="connections[0].host"]',
	)
	await edit(east!, 'edited east')
	await edit(west!, 'edited west')
	await clickSave(container)
	expect(east!.getAttribute('aria-invalid')).not.toBe('true')
	expect(west!.getAttribute('aria-invalid')).toBe('true')
	expect(container.textContent?.match(/West host is invalid/g)).toHaveLength(1)
	expect(container.textContent?.match(/Literal key is invalid/g)).toHaveLength(1)
	expect(container.querySelector('[role="alert"]')?.textContent).toContain(
		'$.west.connections["0"].host · Literal key is invalid',
	)
	expect(container.querySelector('[role="alert"]')?.textContent).not.toContain(
		'West host is invalid',
	)
})

async function workspaceEditor(config: Partial<RuntimeManagementClient['config']>, mode = 'form') {
	const session = new WorkspaceSession({ basepath: '/' })
	let setLocale!: ReturnType<typeof useAppLocale>['setLocale']
	function Workspace() {
		setLocale = useAppLocale().setLocale
		return <Workbench instance={session.workbench} />
	}
	const { container, render } = surface({
		get: async () => snapshot,
		follow: async () => ({ [Symbol.dispose]() {} }),
		presentation: async () => ({
			ok: true,
			plan: { version: 3, sections: mode === 'form' ? sections.slice(0, 1) : [] },
		}),
		...config,
	})
	cleanups.push(() => session.dispose())
	await render(
		<WorkspaceProviders session={session}>
			<AppLocaleProvider>
				<Workspace />
			</AppLocaleProvider>
		</WorkspaceProviders>,
	)
	const id = await openDocument(session, buildPluginDetailHref(owner))
	const control = (documentId: string) =>
		input(container.querySelector(`[data-worksplit-content="${documentId}"]`)!)
	const panel = container.querySelector<HTMLElement>(`[data-worksplit-content="${id}"]`)!
	const view = mode === 'YAML' ? await waitYamlEditor(panel) : undefined
	await vi.waitFor(() =>
		expect(view?.state.doc.toString() ?? control(id).value).toContain('on-call'),
	)
	return { session, id, control, panel, view, setLocale }
}

async function confirmClose() {
	await vi.waitFor(() => expect(button(document, '保存并继续')).toBeDefined())
	await click(document, '保存并继续')
}

it('closes a reverted document directly without issuing a save', async () => {
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>()
	const { session, id, control } = await workspaceEditor({ patch })
	await edit(control(id), 'temporary')
	await edit(control(id), initial.destination)
	expect(session.documents.get(id)?.isDirty()).toBe(false)
	await act(async () =>
		expect(await session.workbench.close(id)).toMatchObject({ status: 'applied' }),
	)
	expect(patch).not.toHaveBeenCalled()
})

it('closes a changed copy only after its write is acknowledged and leaves the other draft available', async () => {
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockRejectedValueOnce(new Error('connection interrupted'))
		.mockResolvedValueOnce(savedConfig({ ...initial, destination: 'dispatch' }))
	const { session, id, control } = await workspaceEditor({ patch })
	const copy = await openDocument(session, buildPluginDetailHref(owner), true)
	await edit(control(id), 'operator notes')
	await edit(control(copy), 'dispatch')
	expect(control(id).id).not.toBe(control(copy).id)

	let closing!: ReturnType<typeof session.workbench.close>
	await act(async () => {
		closing = session.workbench.close(copy)
	})
	await confirmClose()
	await act(async () => expect(await closing).toMatchObject({ status: 'denied' }))
	expect(control(copy).value).toBe('dispatch')

	await act(async () => {
		closing = session.workbench.close(copy)
	})
	await confirmClose()
	await act(async () => expect(await closing).toMatchObject({ status: 'applied' }))
	expect(session.workbench.getDocuments().map(({ id: documentId }) => documentId)).toEqual([id])
	expect(control(id).value).toBe('operator notes')
	expect(session.documents.get(id)?.isDirty()).toBe(true)
})

it('blocks close when a user edits again before the earlier save settles', async () => {
	const pending = Promise.withResolvers<ConfigResult>()
	const patch = vi.fn(() => pending.promise)
	const { session, id, control } = await workspaceEditor({ patch })
	await edit(control(id), 'initial correction')
	let closing!: ReturnType<typeof session.workbench.close>
	await act(async () => {
		closing = session.workbench.close(id)
	})
	await confirmClose()
	expect(patch).toHaveBeenCalledOnce()
	await edit(control(id), 'newer correction')
	await act(async () => {
		pending.resolve(savedConfig({ ...initial, destination: 'initial correction' }))
		expect(await closing).toMatchObject({ status: 'denied' })
	})
	expect(control(id).value).toBe('newer correction')
	expect(session.documents.get(id)?.isDirty()).toBe(true)
})

async function waitYamlEditor(container: ParentNode) {
	let view: EditorView | null = null
	await vi.waitFor(() => {
		const cm = container.querySelector<HTMLElement>('.cm-editor')
		view = cm ? EditorView.findFromDOM(cm) : null
		expect(view).not.toBeNull()
	})
	return view!
}

async function editYaml(view: EditorView, value: string) {
	await act(async () => {
		view.dispatch({
			changes: { from: 0, to: view.state.doc.length, insert: value },
		})
	})
}

it.each(['form', 'YAML'])(
	'protects a %s draft when follow observes an external revision before the save acknowledgement',
	async (mode) => {
		const external = configSnapshot({ destination: 'external' }, { managedRevision: 'external' })
		const get = vi
			.fn<RuntimeManagementClient['config']['get']>()
			.mockResolvedValueOnce(snapshot)
			.mockResolvedValue(external)
		const follow = vi
			.fn<RuntimeManagementClient['config']['follow']>()
			.mockResolvedValue({ [Symbol.dispose]() {} })
		const acknowledgement = Promise.withResolvers<ConfigResult>()
		const patch = vi
			.fn<RuntimeManagementClient['config']['patch']>()
			.mockReturnValueOnce(acknowledgement.promise)
		const { session, id, panel, view } = await workspaceEditor({ get, follow, patch }, mode)
		const draft = view ? 'destination: submitted' : 'newer draft'
		if (view) await editYaml(view, draft)
		else await edit(input(panel), 'submitted')
		await click(panel, view ? '保存 YAML' : '保存')
		expect(patch).toHaveBeenCalledOnce()
		if (!view) await edit(input(panel), draft)
		await act(async () => follow.mock.calls[0]![1](external))
		await vi.waitFor(() => expect(panel.textContent).toContain('保存层修订冲突'))
		await act(async () => acknowledgement.resolve(savedConfig({ destination: 'submitted' })))
		expect(get).toHaveBeenCalledTimes(3)
		expect(view?.state.doc.toString() ?? input(panel).value).toBe(draft)
		expect(session.documents.get(id)?.isDirty()).toBe(true)
		await click(panel, '放弃草稿并加载最新')
		await vi.waitFor(() =>
			expect(view?.state.doc.toString() ?? input(panel).value).toContain('external'),
		)
		expect(patch).toHaveBeenCalledOnce()
	},
)

it('ignores a late presentation after switching back to the original language', async () => {
	const late = Promise.withResolvers<ConfigPresentationResult>()
	const presentation = vi
		.fn<RuntimeManagementClient['config']['presentation']>()
		.mockResolvedValueOnce({ ok: true, plan: { version: 3, sections: sections.slice(0, 1) } })
		.mockReturnValueOnce(late.promise)
	const { panel, setLocale } = await workspaceEditor({ presentation })
	const editor = input(panel)
	await edit(editor, 'keep this draft')
	await act(async () => setLocale('en'))
	expect(presentation).toHaveBeenLastCalledWith(owner, { locale: 'en' })
	expect(button(panel, 'Save').disabled).toBe(true)
	await act(async () => setLocale('zh-CN'))
	await act(async () => late.resolve({ ok: true, plan: { version: 3, sections: [] } }))
	expect(input(panel)).toBe(editor)
	expect(editor.value).toBe('keep this draft')
	expect(saveButton(panel).disabled).toBe(false)
	expect(presentation).toHaveBeenCalledTimes(2)
})

it.each(['form', 'YAML'])(
	'keeps the %s draft and close guard through a failed language change and pending retry',
	async (mode) => {
		const plan = (title: string): ConfigPresentationResult => ({
			ok: true,
			plan: {
				version: 3,
				sections: mode === 'form' ? [{ ...sections[0]!, title }] : [],
			},
		})
		const retry = Promise.withResolvers<ConfigPresentationResult>()
		const presentation = vi
			.fn<RuntimeManagementClient['config']['presentation']>()
			.mockResolvedValueOnce(plan('值班通知'))
			.mockRejectedValueOnce(new Error('Translation unavailable'))
			.mockReturnValueOnce(retry.promise)
		const patch = vi.fn<RuntimeManagementClient['config']['patch']>()
		const { session, id, panel, view, setLocale } = await workspaceEditor(
			{ presentation, patch },
			mode,
		)
		const editor = view?.dom ?? input(panel)
		const draft = view ? 'destination: local draft' : 'local draft'
		if (view) await editYaml(view, draft)
		else await edit(input(panel), draft)
		await act(async () => setLocale('en'))
		await vi.waitFor(() => expect(panel.textContent).toContain('Translation unavailable'))
		expect(presentation).toHaveBeenLastCalledWith(owner, { locale: 'en' })
		expect(editor.isConnected).toBe(true)
		expect(session.documents.get(id)?.isDirty()).toBe(true)
		const save = () => button(panel, view ? 'Save YAML' : 'Save')
		expect(save().disabled).toBe(true)
		await click(panel, 'Retry')
		expect(presentation).toHaveBeenCalledTimes(3)
		expect(save().disabled).toBe(true)
		await act(async () => session.documents.get(id)?.editor?.save?.())
		expect(patch).not.toHaveBeenCalled()
		await act(async () => retry.resolve(plan('On call')))
		await vi.waitFor(() => expect(save().disabled).toBe(false))
		expect(editor.isConnected).toBe(true)
		expect(view?.state.doc.toString() ?? input(panel).value).toBe(draft)
		expect(session.documents.get(id)?.isDirty()).toBe(true)
		expect(panel.textContent).not.toContain('Translation unavailable')
		expect(patch).not.toHaveBeenCalled()
	},
)

it.each(['form', 'YAML'])(
	'keeps the %s draft and close guard when an uncertain save and its reread both fail',
	async (mode) => {
		const external = configSnapshot({ destination: 'external' }, { managedRevision: 'external' })
		const get = vi
			.fn<RuntimeManagementClient['config']['get']>()
			.mockResolvedValueOnce(snapshot)
			.mockRejectedValueOnce(new Error('Cannot read configuration'))
			.mockResolvedValue(external)
		const patch = vi
			.fn<RuntimeManagementClient['config']['patch']>()
			.mockRejectedValueOnce(new Error('Lost acknowledgement'))
			.mockResolvedValue(savedConfig({ destination: 'dispatch' }))
		const { session, id, panel, view } = await workspaceEditor({ get, patch }, mode)
		const editor = view?.dom ?? input(panel)
		const draft = view ? 'destination: dispatch' : 'dispatch'
		if (view) await editYaml(view, draft)
		else await edit(input(panel), draft)
		const save = () => (view ? button(panel, '保存 YAML') : saveButton(panel))
		await act(async () => save().click())
		await vi.waitFor(() => expect(panel.textContent).toContain('Cannot read configuration'))
		expect(session.documents.get(id)?.isDirty()).toBe(true)
		expect(save().matches(':disabled')).toBe(true)
		let closing!: ReturnType<typeof session.workbench.close>
		await act(async () => {
			closing = session.workbench.close(id)
		})
		await confirmClose()
		await act(async () => expect(await closing).toMatchObject({ status: 'denied' }))
		expect(patch).toHaveBeenCalledOnce()
		await click(panel, '重试')
		await vi.waitFor(() => expect(panel.textContent).toContain('保存层修订冲突'))
		expect(editor.isConnected).toBe(true)
		expect(view?.state.doc.toString() ?? input(panel).value).toBe(draft)
		expect(patch).toHaveBeenCalledOnce()
		await click(panel, '基于最新修订重新提交')
		expect(patch).toHaveBeenLastCalledWith(
			owner,
			expect.objectContaining({ set: { destination: 'dispatch' } }),
			{ expectedManagedRevision: 'external' },
		)
		await vi.waitFor(() => expect(session.documents.get(id)?.isDirty()).toBe(false))
	},
)

it('edits rich YAML using the revision and keys of its original saved layer', async () => {
	const savedInput = { threshold: 12n, oldField: true }
	const next = { threshold: 9007199254740995n }
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValue(savedConfig(next))
	const { container, render } = surface({ patch })
	const onDirtyChange = vi.fn()
	const editor = (state: PluginConfigSnapshot) => (
		<MantineProvider env="test">
			<ConfigYamlEditor owner={owner} snapshot={state} onDirtyChange={onDirtyChange} />
		</MantineProvider>
	)
	await render(editor(configSnapshot(savedInput)))
	const view = await waitYamlEditor(container)
	await vi.waitFor(() => expect(view.state.doc.toString()).toContain('!bigint'))
	await editYaml(view, 'threshold: !bigint 9007199254740995')
	await render(
		editor(configSnapshot({ ...savedInput, concurrent: 'keep' }, { managedRevision: 'external' })),
	)
	expect(view.state.doc.toString()).toBe('threshold: !bigint 9007199254740995')
	await click(container, '保存 YAML')
	expect(patch).toHaveBeenCalledExactlyOnceWith(
		owner,
		{
			set: next,
			remove: [['oldField']],
		},
		{ expectedManagedRevision: 'config:initial' },
	)
	expect(onDirtyChange).toHaveBeenLastCalledWith(false)
})

it('lets the operator explicitly submit a draft against the newer saved revision', async () => {
	const external = configSnapshot(
		{ ...initial, destination: 'external' },
		{ managedRevision: 'config:external' },
	)
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValueOnce({
			ok: false,
			code: 'revision_conflict',
			state: 'unchanged',
			message: 'Reload required',
			managedRevision: external.managedRevision,
		})
		.mockResolvedValueOnce(savedConfig({ ...initial, destination: 'draft' }))
	const { container, render } = surface({ patch })
	await render(showConfig(snapshot))
	await edit(input(container), 'draft')
	await click(container, '保存')
	await render(showConfig(external))
	expect(input(container).value).toBe('draft')
	await click(container, '基于最新修订重新提交')
	expect(patch).toHaveBeenLastCalledWith(
		owner,
		{ set: { destination: 'draft' } },
		{ expectedManagedRevision: external.managedRevision },
	)
})

it('reloads the latest YAML baseline on discard, then restores inheritance explicitly', async () => {
	const reset = vi
		.fn<RuntimeManagementClient['config']['reset']>()
		.mockResolvedValue(savedConfig({}, { managedInput: null }))
	const { container, render } = surface({ reset })
	const onDirtyChange = vi.fn()
	const editor = (state: PluginConfigSnapshot) => (
		<MantineProvider env="test">
			<ConfigYamlEditor owner={owner} snapshot={state} onDirtyChange={onDirtyChange} />
		</MantineProvider>
	)
	await render(editor(snapshot))
	const view = await waitYamlEditor(container)
	await vi.waitFor(() => expect(view.state.doc.toString()).toContain('on-call'))
	await editYaml(view, 'destination: local draft')
	await render(
		editor(configSnapshot({ destination: 'external' }, { managedRevision: 'config:external' })),
	)
	await click(container, '放弃草稿并加载最新')
	await vi.waitFor(() => expect(view.state.doc.toString()).toContain('external'))
	await clickMoreMenuItem(container, '恢复继承')
	expect(reset).toHaveBeenCalledExactlyOnceWith(owner, undefined, {
		expectedManagedRevision: 'config:external',
	})
	await vi.waitFor(() => expect(view.state.doc.toString().trim()).toBe('{}'))
})

it('uses each adoption receipt without replacing it with a stale or failed read', async () => {
	const pending = configSnapshot(initial, {
		desiredRevision: 2,
		application: 'saved-not-applied',
		applyFailure: { code: 'listener_failed', message: 'Token missing' },
	})
	const get = vi
		.fn<RuntimeManagementClient['config']['get']>()
		.mockResolvedValueOnce(pending)
		.mockRejectedValue(new Error('Read unavailable'))
	const apply = vi
		.fn<RuntimeManagementClient['config']['apply']>()
		.mockResolvedValueOnce(
			configSnapshot(initial, {
				desiredRevision: 2,
				application: 'saved-not-applied',
				applyFailure: { code: 'listener_failed', message: 'Token expired' },
			}),
		)
		.mockResolvedValueOnce(configSnapshot(initial, { desiredRevision: 2, appliedRevision: 2 }))
	const { panel } = await workspaceEditor({ get, apply })
	await click(panel, '重试采用')
	await vi.waitFor(() => expect(panel.textContent).toContain('Token expired'))
	expect(apply).toHaveBeenCalledExactlyOnceWith(owner, 2)
	await click(panel, '重试采用')
	await vi.waitFor(() => expect(panel.textContent).not.toContain('重试采用'))
	expect(panel.textContent).not.toContain('Token expired')
	expect(panel.textContent).not.toContain('Read unavailable')
	expect(get).toHaveBeenCalledOnce()
})

it('closes a dirty YAML draft on Save and continue once the write succeeds', async () => {
	const patch = vi
		.fn<RuntimeManagementClient['config']['patch']>()
		.mockResolvedValue(savedConfig({ ...initial, destination: 'yaml-closed' }))
	const { session, id, view } = await workspaceEditor({ patch }, 'YAML')
	await editYaml(view!, 'destination: yaml-closed\n')
	await vi.waitFor(() => expect(session.documents.get(id)?.isDirty()).toBe(true))

	let closing!: ReturnType<typeof session.workbench.close>
	await act(async () => {
		closing = session.workbench.close(id)
	})
	await confirmClose()
	await act(async () => expect(await closing).toMatchObject({ status: 'applied' }))
	expect(patch).toHaveBeenCalledOnce()
	expect(session.workbench.getDocuments()).toEqual([])
})

it('keeps mode switching interactive on read-only plugin configs while disabling field inputs', async () => {
	const get = vi
		.fn<RuntimeManagementClient['config']['get']>()
		.mockResolvedValue(configSnapshot(initial, { readonly: true }))
	const { id, panel, control } = await workspaceEditor({ get })
	expect(control(id).matches(':disabled')).toBe(true)
	const yamlRadio = panel.querySelector<HTMLInputElement>('input[type="radio"][value="yaml"]')
	expect(yamlRadio).not.toBeNull()
	expect(yamlRadio!.matches(':disabled')).toBe(false)
	await act(async () => {
		yamlRadio!.click()
	})
	const view = await waitYamlEditor(panel)
	await vi.waitFor(() => expect(view.state.doc.toString()).toContain('on-call'))
})

it('keeps YAML schema diagnostics after a failed replace submit without wiping them on settle', async () => {
	const patch = vi.fn<RuntimeManagementClient['config']['patch']>().mockResolvedValue({
		ok: false,
		code: 'validation_failed',
		message: 'Invalid destination',
		errors: {
			nested: {
				destination: [
					{
						path: ['destination'],
						message: 'Destination is reserved',
					},
				],
			},
		},
	} as never)
	const { container, render } = surface({ patch })
	const editor = (state: PluginConfigSnapshot) => (
		<MantineProvider env="test">
			<ConfigYamlEditor owner={owner} snapshot={state} onDirtyChange={vi.fn()} />
		</MantineProvider>
	)
	await render(editor(snapshot))
	const view = await waitYamlEditor(container)
	await vi.waitFor(() => expect(view.state.doc.toString()).toContain('on-call'))
	await editYaml(view, 'destination: forbidden\n')
	await render(
		editor(configSnapshot({ destination: 'external' }, { managedRevision: 'config:external' })),
	)
	await click(container, '基于最新修订重新提交')
	await vi.waitFor(() => expect(container.textContent).toContain('Destination is reserved'))
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(container.textContent).toContain('Destination is reserved')
	expect(container.textContent).toContain('1 处错误')
})
