// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type {
	PluginCatalogSnapshot,
	PluginCatalogLayoutMutationResult,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { createManagementQueryClient, managementQueryKeys } from '../../../src/app/managementQuery'
import type { notifyAndRecord } from '../../../src/app/notifications/notifyBridge'
import { PluginCatalog } from '../../../src/app/plugins/catalog/PluginCatalog'
import { WorkbenchNavigationProvider } from '../../../src/app/workbench/context'
import { RuntimeManagementClientProvider } from '../../../src/runtime'
import { controlCatalog, controlNode, controlStatus } from '../../fixtures/plugin-controls'
import { prepareReactDom } from '../../fixtures/react-dom'

const notify = vi.hoisted(() => vi.fn<typeof notifyAndRecord>())
vi.mock('../../../src/app/notifications/notifyBridge', () => ({ notifyAndRecord: notify }))

const queryKey = managementQueryKeys.pluginOverview()
const owner = controlNode('Orders')
const baseline: PluginCatalogSnapshot = {
	...controlCatalog([
		controlStatus(owner),
		controlStatus(controlNode('Search')),
		controlStatus(controlNode('Cache')),
	]),
	sections: [{ sectionId: 'shared', name: 'Automatic', basis: { kind: 'shared' }, nodes: [owner] }],
}
const saved = (name: string): PluginCatalogSnapshot => ({
	...baseline,
	sections: [{ sectionId: 'manual:shared', name, basis: { kind: 'manual' }, nodes: [owner] }],
})

beforeEach(() => {
	prepareReactDom()
	notify.mockClear()
	if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})

async function mountCatalog() {
	const queryClient = createManagementQueryClient()
	queryClient.setQueryData(queryKey, baseline)
	const snapshot = vi.fn<RuntimeManagementClient['catalog']['snapshot']>()
	const updateLayout = vi.fn<RuntimeManagementClient['catalog']['updateLayout']>()
	const client = { catalog: { snapshot, updateLayout } } as unknown as RuntimeManagementClient
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	onTestFinished(async () => {
		await act(async () => root.unmount())
		queryClient.clear()
		document.body.replaceChildren()
		window.localStorage.clear()
		vi.unstubAllGlobals()
	})
	const show = async (visible: boolean) => {
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={client}>
						<QueryClientProvider client={queryClient}>
							<WorkbenchNavigationProvider value={{ navigate: vi.fn(), openTab: vi.fn() }}>
								{visible ? <PluginCatalog /> : null}
							</WorkbenchNavigationProvider>
						</QueryClientProvider>
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			),
		)
	}
	await show(true)
	const edit = () => container.querySelector<HTMLButtonElement>('[aria-label="编辑分组"]')!
	const submit = async (name: string | null) => {
		expect(edit().disabled).toBe(false)
		await act(async () => edit().click())
		if (name !== null) {
			const input = document.querySelector<HTMLInputElement>('[aria-label="分组名称"]')!
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name)
				input.dispatchEvent(new Event('input', { bubbles: true }))
			})
		}
		const label = name === null ? '恢复自动分组' : '保存'
		const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
			(candidate) => candidate.textContent === label,
		)!
		await act(async () => button.click())
	}
	const settle = async () => {
		await act(async () => {
			await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0), { interval: 5 })
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
	}
	return { container, show, submit, settle, edit, snapshot, updateLayout, queryClient }
}

it('serializes successive edits across panel unmounts and falls back to the last acknowledgement on rejection', async () => {
	const { container, show, submit, settle, snapshot, updateLayout, queryClient } =
		await mountCatalog()
	const first = Promise.withResolvers<PluginCatalogLayoutMutationResult>()
	const next = Promise.withResolvers<PluginCatalogLayoutMutationResult>()
	updateLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
	await submit('First')
	await show(false)
	expect(updateLayout).toHaveBeenCalledExactlyOnceWith({
		sections: [{ sectionId: 'shared', name: 'First', nodes: [owner] }],
	})
	await show(true)
	expect(container.textContent).toContain('First')
	await submit('Latest')
	await show(false)
	await show(true)
	expect(container.textContent).toContain('Latest')
	expect(updateLayout).toHaveBeenCalledOnce()
	await act(async () => {
		first.resolve({ ok: true, sections: saved('Confirmed').sections })
		await vi.waitFor(() => expect(updateLayout).toHaveBeenCalledTimes(2), { interval: 5 })
	})
	expect(updateLayout.mock.calls[1]![0].sections?.[0]?.name).toBe('Latest')
	expect(container.textContent).toContain('Latest')
	expect(queryClient.getQueryData(queryKey)).toEqual(saved('Confirmed'))
	const rejected = {
		ok: false,
		code: 'mutation_rejected',
		state: 'unchanged',
		error: 'Group no longer exists',
	} as const
	next.resolve(rejected)
	await settle()
	expect(container.textContent).toContain('Confirmed')
	expect(container.textContent).not.toContain('Latest')
	expect(snapshot).not.toHaveBeenCalled()
	expect(JSON.parse(notify.mock.calls[0]![0].diagnosticText!)).toEqual(rejected)
})

it('retains confirmed sections through a failed readback and ignores a pre-commit response', async () => {
	const { container, submit, settle, edit, snapshot, updateLayout, queryClient } =
		await mountCatalog()
	const old = Promise.withResolvers<PluginCatalogSnapshot>()
	const write = Promise.withResolvers<PluginCatalogLayoutMutationResult>()
	updateLayout.mockReturnValueOnce(write.promise)
	snapshot
		.mockReturnValueOnce(old.promise)
		.mockRejectedValueOnce(new Error('readback failed'))
		.mockResolvedValueOnce(saved('Latest server layout'))
	await submit('Local')
	let oldRead!: Promise<void>
	await act(async () => {
		oldRead = queryClient.invalidateQueries({ queryKey })
	})
	expect(snapshot).toHaveBeenCalledOnce()
	write.resolve({ ok: true, sections: saved('Canonical').sections })
	await settle()
	await act(async () => {
		old.resolve(baseline)
		await oldRead
	})
	expect(queryClient.getQueryData(queryKey)).toEqual(saved('Canonical'))
	expect(container.textContent).toContain('Canonical')
	expect(container.textContent).toContain('readback failed')
	expect(edit().disabled).toBe(true)
	expect(notify).not.toHaveBeenCalled()
	await act(async () => {
		;[...container.querySelectorAll('button')]
			.find((button) => button.textContent === '重试')!
			.click()
		await vi.waitFor(
			() => expect(queryClient.getQueryData(queryKey)).toEqual(saved('Latest server layout')),
			{ interval: 5 },
		)
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(container.textContent).toContain('Latest server layout')
	expect(edit().disabled).toBe(false)
	expect(updateLayout).toHaveBeenCalledOnce()
})

it.each(['unknown reset', 'lost save response'])(
	'reconciles %s without replaying the write',
	async (scenario) => {
		const { container, submit, settle, snapshot, updateLayout } = await mountCatalog()
		const reset = scenario === 'unknown reset'
		if (reset)
			updateLayout.mockResolvedValueOnce({
				ok: false,
				code: 'persistence_failed',
				state: 'unknown',
				error: 'disk failure',
			})
		else updateLayout.mockRejectedValueOnce(new Error('connection lost'))
		snapshot.mockResolvedValueOnce(saved('Read back'))
		await submit(reset ? null : 'Uncertain')
		await settle()
		expect(updateLayout).toHaveBeenCalledExactlyOnceWith({
			sections: reset ? null : [{ sectionId: 'shared', name: 'Uncertain', nodes: [owner] }],
		})
		expect(snapshot).toHaveBeenCalledOnce()
		expect(container.textContent).toContain('Read back')
		expect(notify).toHaveBeenCalledOnce()
		expect(notify.mock.calls[0]![0]).toMatchObject({
			color: 'yellow',
			message: reset ? 'disk failure' : 'connection lost',
		})
	},
)

it('keeps ungrouped ordering local while an explicit save pins the automatic layout', async () => {
	const { container, submit, settle, snapshot, updateLayout } = await mountCatalog()
	const rows = () => [...container.querySelectorAll<HTMLElement>('[data-plugin-row=true]')]
	const first = rows()[0]!
	await act(async () => {
		first.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
	})
	await act(async () => {
		container
			.querySelector('[aria-label="插件列表与分组"]')!
			.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', bubbles: true }))
	})
	expect(rows()[1]).toBe(first)
	expect(updateLayout).not.toHaveBeenCalled()
	updateLayout.mockResolvedValueOnce({ ok: true, sections: saved('Automatic').sections })
	snapshot.mockResolvedValueOnce(saved('Automatic'))
	await submit('Automatic')
	await settle()
	expect(updateLayout).toHaveBeenCalledExactlyOnceWith({
		sections: [{ sectionId: 'shared', name: 'Automatic', nodes: [owner] }],
	})
})
