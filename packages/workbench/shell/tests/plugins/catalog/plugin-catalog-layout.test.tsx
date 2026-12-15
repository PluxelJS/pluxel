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
const search = controlNode('Search')
const cache = controlNode('Cache')
const baseline: PluginCatalogSnapshot = {
	...controlCatalog([controlStatus(owner), controlStatus(search), controlStatus(cache)]),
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

function dialogButton(label: string) {
	return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
		(candidate) => candidate.textContent === label,
	)!
}

async function mountCatalog(initial = baseline) {
	const queryClient = createManagementQueryClient()
	queryClient.setQueryData(queryKey, initial)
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
	const openEditor = async (name: string | null) => {
		expect(edit().disabled).toBe(false)
		await act(async () => edit().click())
		if (name !== null) {
			const input = document.querySelector<HTMLInputElement>('[aria-label="分组名称"]')!
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name)
				input.dispatchEvent(new Event('input', { bubbles: true }))
			})
		}
	}
	const submit = async (name: string | null) => {
		await openEditor(name)
		await act(async () => dialogButton(name === null ? '恢复自动分组' : '保存').click())
	}
	const refresh = () =>
		act(async () => {
			await queryClient.invalidateQueries({ queryKey })
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
	const settle = async () => {
		await act(async () => {
			await vi.waitFor(() => expect(queryClient.isMutating()).toBe(0), { interval: 5 })
			await new Promise((resolve) => setTimeout(resolve, 0))
		})
	}
	return {
		container,
		show,
		openEditor,
		submit,
		refresh,
		settle,
		edit,
		snapshot,
		updateLayout,
		queryClient,
	}
}

const firstGroup = { ...saved('First').sections[0]!, nodes: [owner, search] }
const lastGroup = { ...firstGroup, sectionId: 'manual:last', name: 'Last', nodes: [cache] }
const grouped = { ...baseline, sections: [firstGroup, lastGroup] }

it.each([
	['membership', [{ ...firstGroup, nodes: [owner] }, lastGroup]],
	['member order', [{ ...firstGroup, nodes: [search, owner] }, lastGroup]],
	['group order', [lastGroup, firstGroup]],
	['name', [{ ...firstGroup, name: 'Renamed' }, lastGroup]],
	['identity', [{ ...firstGroup, sectionId: 'manual:new' }, lastGroup]],
] as const)('blocks an open editor after the catalog changes %s', async (_change, sections) => {
	const { openEditor, snapshot, updateLayout, refresh } = await mountCatalog(grouped)
	await openEditor('Local draft')
	snapshot.mockResolvedValueOnce({ ...grouped, sections })
	await refresh()
	expect(dialogButton('保存').disabled).toBe(true)
	expect(dialogButton('恢复自动分组').disabled).toBe(true)
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain('分组已变化')
	await act(async () => dialogButton('保存').click())
	expect(updateLayout).not.toHaveBeenCalled()
})

it('retains the selected placement across a status refresh and blocks a stale move by Enter', async () => {
	const { container, refresh, snapshot, updateLayout } = await mountCatalog(grouped)
	const row = container.querySelector<HTMLElement>('[data-plugin-row=true]')!
	await act(async () => {
		row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
	})
	await act(async () => {
		container.querySelector<HTMLButtonElement>('[aria-label="移动到分组"]')!.click()
	})
	const target = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
	await act(async () => target.click())
	await act(async () => {
		;[...document.querySelectorAll<HTMLElement>('[role="option"]')]
			.find((option) => option.textContent === 'Last')!
			.click()
	})
	snapshot.mockResolvedValueOnce({
		...grouped,
		plugins: grouped.plugins.map((plugin) => ({ ...plugin, autoStart: false })),
	})
	await refresh()
	expect(target.value).toBe('Last')
	expect(dialogButton('移动').disabled).toBe(false)
	snapshot.mockResolvedValueOnce({ ...grouped, sections: [firstGroup] })
	await refresh()
	expect(dialogButton('移动').disabled).toBe(true)
	await act(async () => {
		target.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	})
	expect(updateLayout).not.toHaveBeenCalled()
})

it('keeps group edits through a failed read and resumes only after an equivalent layout reloads', async () => {
	const { openEditor, refresh, snapshot, updateLayout, settle } = await mountCatalog()
	await openEditor('Local draft')
	snapshot.mockRejectedValueOnce(new Error('Cannot read groups')).mockResolvedValueOnce({
		...baseline,
		plugins: baseline.plugins.map((plugin) => ({ ...plugin, autoStart: false })),
	})
	await refresh()
	expect(dialogButton('保存').disabled).toBe(true)
	expect(dialogButton('恢复自动分组').disabled).toBe(true)
	await act(async () => {
		dialogButton('重试').click()
		await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2), { interval: 5 })
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(dialogButton('保存').disabled).toBe(false)
	updateLayout.mockResolvedValueOnce({ ok: true, sections: saved('Local draft').sections })
	snapshot.mockResolvedValueOnce(saved('Local draft'))
	await act(async () => dialogButton('保存').click())
	await settle()
	expect(updateLayout).toHaveBeenCalledExactlyOnceWith({
		sections: [{ sectionId: 'shared', name: 'Local draft', nodes: [owner] }],
	})
})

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
