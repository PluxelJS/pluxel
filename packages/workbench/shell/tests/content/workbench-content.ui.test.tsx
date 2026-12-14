// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { ContextLogger } from '@pluxel/core'
import { parseWorkbenchContentPlan } from '@pluxel/core/internal'
import { workbench } from '@pluxel/workbench'
import type {
	WorkbenchContentDataOutcome,
	WorkbenchContentPlan,
	WorkbenchContentPresentation,
	WorkbenchOpenedContentHandle,
} from '@pluxel/workbench/client'
import {
	WorkbenchContentTarget,
	attachWorkbenchContentTarget,
	prepareWorkbenchContentContract,
} from '@pluxel/workbench/internal'
import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import * as v from 'valibot'
import type { FieldNode } from 'valibot-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppLocaleProvider } from '../../src/app/frames/AppLocaleProvider'
import { WorkbenchContentController } from '../../src/app/workbench/WorkbenchContentController'
import { WorkbenchContentRenderer } from '../../src/app/workbench/WorkbenchContentRenderer'
import { type WorkbenchContentInteraction } from '../../src/app/workbench/WorkbenchContentSlots'
import { prepareReactDom } from '../fixtures/react-dom'

const statusField = field({
	kind: 'picklist',
	name: 'status',
	control: 'select',
	entries: [{ value: 'ready', label: 'Ready to serve' }],
})
const profileField = field({
	kind: 'object',
	name: 'profile',
	fields: [
		field({ kind: 'string', name: 'host', control: 'text', label: 'Host', depth: 1 }),
		field({ kind: 'boolean', name: 'enabled', control: 'switch', label: 'Enabled', depth: 1 }),
	],
})
const nameField = field({ kind: 'string', name: 'name', control: 'text', label: 'Name' })
const titleField = field({ kind: 'string', name: 'title', control: 'text', label: 'Title' })

const plan = {
	version: 1,
	kind: 'workbench-content',
	document: {
		version: 1,
		blocks: [
			{ type: 'slot', key: 'status' },
			{ type: 'slot', key: 'refresh' },
			{ type: 'slot', key: 'restart' },
			{ type: 'slot', key: 'save' },
			{ type: 'slot', key: 'edit' },
		],
	},
	slots: [
		{ kind: 'data', key: 'status', display: 'block' },
		{ kind: 'action', key: 'refresh', display: 'block', label: 'Refresh', input: 'none' },
		{
			kind: 'action',
			key: 'restart',
			display: 'block',
			label: 'Restart',
			input: 'none',
			confirm: 'Restart the service?',
		},
		{ kind: 'action', key: 'save', display: 'block', label: 'Save', input: 'embedded' },
		{ kind: 'action', key: 'edit', display: 'block', label: 'Edit', input: 'dialog' },
	],
} satisfies WorkbenchContentPlan

const presentation = {
	slots: [
		{ kind: 'data', key: 'status', display: 'block', field: statusField },
		{ kind: 'action', key: 'refresh', label: 'Refresh', input: 'none' },
		{
			kind: 'action',
			key: 'restart',
			label: 'Restart',
			input: 'none',
			confirm: 'Restart the service?',
		},
		{ kind: 'action', key: 'save', label: 'Save', input: 'embedded', fields: [nameField] },
		{ kind: 'action', key: 'edit', label: 'Edit', input: 'dialog', fields: [titleField] },
	],
} satisfies WorkbenchContentPresentation

const initialData = {
	sequence: 1,
	ok: true,
	data: { status: 'ready' },
} satisfies WorkbenchContentDataOutcome

const mounted = new Set<Root>()

beforeEach(() => {
	prepareReactDom()
})

afterEach(async () => {
	await act(async () => {
		for (const root of mounted) root.unmount()
	})
	mounted.clear()
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('interactive Workbench Content', () => {
	it('recovers an initial error and later retries stale data without reopening Content', async () => {
		let observer!: (outcome: WorkbenchContentDataOutcome) => void | Promise<void>
		const subscribe = vi.fn(async (next: typeof observer): Promise<WorkbenchContentDataOutcome> => {
			observer = next
			return { sequence: 1, ok: false, code: 'load_failed' }
		})
		const load = vi
			.fn()
			.mockResolvedValueOnce({ ...initialData, sequence: 2 })
			.mockResolvedValueOnce({ sequence: 4, ok: true, data: { status: 'recovered' } })
		const { container } = await renderInteractive({ subscribe, load })

		expect(container.textContent).toContain('数据加载失败')
		expect(container.textContent).not.toContain('Ready to serve')
		await click(button(container, '重试'))
		expect(container.textContent).toContain('Ready to serve')

		await act(async () => observer({ sequence: 3, ok: false, code: 'load_failed' }))
		expect(container.textContent).toContain('显示的是上次数据')
		expect(container.textContent).toContain('Ready to serve')
		await click(button(container, '重试'))

		expect(container.textContent).toContain('recovered')
		expect(container.textContent).not.toContain('显示的是上次数据')
		expect(load).toHaveBeenCalledTimes(2)
		expect(subscribe).toHaveBeenCalledOnce()
	})

	it('runs no-input actions, requests confirmation, and applies action-pushed data', async () => {
		const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
		const notify = vi.fn()
		const run = vi.fn(async (key: string) => ({
			action: { ok: true as const, message: `${key} complete` },
			data:
				key === 'refresh'
					? {
							sequence: 2,
							ok: true as const,
							data: { ...initialData.data, status: 'refreshed' },
						}
					: null,
		}))
		const fixture = await renderInteractive({ run }, { confirm, notify })
		await tick()

		await click(button(fixture.container, 'Refresh'))
		expect(run).toHaveBeenCalledWith('refresh')
		expect(fixture.container.textContent).toContain('refresh complete')
		expect(fixture.container.textContent).toContain('refreshed')
		expect(notify).toHaveBeenCalledWith({
			title: 'Refresh',
			message: 'refresh complete',
			tone: 'success',
		})
		expect(
			fixture.container
				.querySelector('.plx-workbenchContent__actionFeedback')
				?.getAttribute('role'),
		).toBe('status')

		await click(button(fixture.container, 'Restart'))
		expect(run).not.toHaveBeenCalledWith('restart')
		await click(button(fixture.container, 'Restart'))
		expect(confirm).toHaveBeenLastCalledWith({
			title: 'Restart',
			message: 'Restart the service?',
			confirmLabel: 'Restart',
			cancelLabel: '取消',
			tone: 'danger',
		})
		expect(run).toHaveBeenCalledWith('restart')
	})

	it('prevents confirmation re-entry and recovers when confirmation rejects', async () => {
		const confirmation = Promise.withResolvers<boolean>()
		const confirm = vi
			.fn()
			.mockImplementationOnce(() => confirmation.promise)
			.mockResolvedValueOnce(true)
		const run = vi.fn(async () => ({ action: { ok: true as const }, data: null }))
		const fixture = await renderInteractive({ run }, { confirm })
		await tick()
		const restart = button(fixture.container, 'Restart')

		await act(async () => {
			restart.click()
			restart.click()
		})

		expect(confirm).toHaveBeenCalledOnce()
		expect(run).not.toHaveBeenCalled()

		await act(async () => confirmation.reject(new Error('dialog unavailable')))
		expect(fixture.container.textContent).toContain('操作失败，请重试。')
		expect(
			fixture.container
				.querySelector('.plx-workbenchContent__actionFeedback')
				?.getAttribute('role'),
		).toBe('alert')

		await click(restart)
		expect(confirm).toHaveBeenCalledTimes(2)
		expect(run).toHaveBeenCalledOnce()
		expect(run).toHaveBeenCalledWith('restart')
	})

	it('keeps action execution active across StrictMode effect replay', async () => {
		const run = vi.fn(async () => ({ action: { ok: true as const }, data: null }))
		const fixture = await renderInteractive({ run }, {}, true)
		await tick()

		await click(button(fixture.container, 'Refresh'))

		expect(run).toHaveBeenCalledOnce()
		expect(run).toHaveBeenCalledWith('refresh')
	})

	it.each(['success', 'validation'] as const)(
		'preserves action drafts edited during a pending response (%s)',
		async (outcome) => {
			let resolve!: (result: unknown) => void
			const run = vi.fn(
				() =>
					new Promise<any>((done) => {
						resolve = done
					}),
			)
			const fixture = await renderInteractive({ run })
			await tick()
			const input = fixture.container.querySelector<HTMLInputElement>('input[name="name"]')!
			await change(input, 'submitted')
			await click(button(fixture.container, 'Save'))
			expect(run).toHaveBeenCalledOnce()
			await change(input, 'newer draft')
			await act(async () =>
				resolve({
					action:
						outcome === 'success'
							? { ok: true }
							: {
									ok: false,
									code: 'validation_failed',
									issues: [{ path: ['name'], message: 'Stale rejection' }],
								},
					data: null,
				}),
			)
			expect(input.value).toBe('newer draft')
			expect(fixture.container.textContent).not.toContain('Stale rejection')
		},
	)

	it('maps server validation into AutoForm, preserves a failed draft, and clears it on success', async () => {
		const run = vi
			.fn()
			.mockResolvedValueOnce({
				action: {
					ok: false,
					code: 'validation_failed',
					issues: [{ path: ['name'], message: 'Name is required' }],
				},
				data: null,
			})
			.mockResolvedValueOnce({ action: { ok: true }, data: null })
		const fixture = await renderInteractive({ run })
		await tick()
		const input = fixture.container.querySelector<HTMLInputElement>('input[name="name"]')!
		const actionForm = fixture.container.querySelector<HTMLFormElement>('form')!
		expect(actionForm.getAttribute('aria-label')).toBe('Save 表单')
		expect(input.getAttribute('aria-label')).toBe('Name')

		await change(input, 'draft name')
		await click(button(fixture.container, 'Save'))

		expect(run).toHaveBeenNthCalledWith(1, 'save', { name: 'draft name' })
		expect(input.value).toBe('draft name')
		expect(fixture.container.textContent).toContain('Name is required')

		await change(input, 'corrected name')
		expect(fixture.container.textContent).not.toContain('Name is required')

		await submit(actionForm)
		expect(run).toHaveBeenNthCalledWith(2, 'save', { name: 'corrected name' })
		expect(input.value).toBe('')
		expect(fixture.container.textContent).not.toContain('Name is required')
	})

	it('submits an empty-start action through its published fields and server schema', async () => {
		const defaultMode = vi.fn(() => 'fixed' as const)
		const save = workbench.action({
			label: 'Save',
			form: 'embedded',
			input: v.strictObject({
				name: v.pipe(v.string(), v.minLength(1)),
				mode: v.optional(v.literal('fixed'), defaultMode),
			}),
		})
		const actionPlan = parseWorkbenchContentPlan({
			version: 1,
			kind: 'workbench-content',
			document: { version: 1, blocks: [{ type: 'slot', key: 'save' }] },
			slots: [{ kind: 'action', key: 'save', display: 'block', label: 'Save', input: 'embedded' }],
		})
		const contract = prepareWorkbenchContentContract({ save }, actionPlan)
		const handler = vi.fn()
		using server = new WorkbenchContentTarget(contract, {
			error: vi.fn(),
		} as unknown as ContextLogger)
		attachWorkbenchContentTarget(server, { actions: new Map([['save', handler]]) })
		const run = vi.fn((key: string, input?: unknown) => server.runDto(key, input))
		const fromPublication: WorkbenchContentPresentation = {
			slots: presentation.slots.map((slot) =>
				slot.key === 'save' ? contract.presentation.slots[0]! : slot,
			),
		}
		const fixture = await renderInteractive({ run }, {}, false, fromPublication)
		const input = fixture.container.querySelector<HTMLInputElement>('input[name="name"]')!
		expect(input.value).toBe('')
		expect(defaultMode).not.toHaveBeenCalled()
		await change(input, 'Ada')
		await click(button(fixture.container, 'Save'))
		expect(run).toHaveBeenCalledExactlyOnceWith('save', { name: 'Ada' })
		expect(defaultMode).toHaveBeenCalledOnce()
		expect(handler).toHaveBeenCalledExactlyOnceWith({ name: 'Ada', mode: 'fixed' })
	})

	it('shows nested server errors beside their inputs and keeps unmounted issues visible', async () => {
		const run = vi
			.fn()
			.mockResolvedValueOnce({
				action: {
					ok: false,
					code: 'validation_failed',
					issues: [
						{ path: ['profile', 'host'], message: 'Invalid nested host' },
						{ path: ['removed'], message: 'Unavailable field rejected' },
					],
				},
				data: null,
			})
			.mockResolvedValueOnce({ action: { ok: true }, data: null })
		const nestedPresentation: WorkbenchContentPresentation = {
			...presentation,
			slots: presentation.slots.map((slot) =>
				slot.kind === 'action' && slot.input === 'embedded' && slot.key === 'save'
					? { ...slot, fields: [profileField] }
					: slot,
			),
		}
		const fixture = await renderInteractive({ run }, {}, false, nestedPresentation)
		await tick()
		const input = fixture.container.querySelector<HTMLInputElement>('input[name="profile.host"]')!
		await change(input, 'invalid')
		await click(button(fixture.container, 'Save'))
		expect(run).toHaveBeenNthCalledWith(1, 'save', { profile: { host: 'invalid' } })
		expect(input.getAttribute('aria-invalid')).toBe('true')
		const errorId = input.getAttribute('aria-describedby')!
		expect(document.getElementById(errorId)?.textContent).toContain('Invalid nested host')
		expect(fixture.container.textContent?.match(/Invalid nested host/g)).toHaveLength(1)
		expect(fixture.container.textContent).toContain('$.removed · Unavailable field rejected')
		await change(input, 'valid.example')
		expect(fixture.container.textContent).not.toContain('Invalid nested host')
		expect(fixture.container.textContent).not.toContain('Unavailable field rejected')
		await submit(fixture.container.querySelector<HTMLFormElement>('form')!)
		expect(run).toHaveBeenNthCalledWith(2, 'save', { profile: { host: 'valid.example' } })
	})

	it('discards a dialog draft when the dialog is cancelled', async () => {
		const fixture = await renderInteractive()
		await tick()

		await click(button(fixture.container, 'Edit'))
		const input = document.body.querySelector<HTMLInputElement>('input[name="title"]')!
		expect(input).toBeInstanceOf(HTMLInputElement)
		await change(input, 'temporary title')
		expect(input.value).toBe('temporary title')
		await click(button(document.body, '取消'))
		expect(input.isConnected).toBe(false)

		await click(button(fixture.container, 'Edit'))
		expect(document.body.querySelector<HTMLInputElement>('input[name="title"]')?.value).toBe('')
	})

	it('exposes a manual refresh button on ready block data slots that calls retry', async () => {
		const pendingLoad = Promise.withResolvers<WorkbenchContentDataOutcome>()
		const load = vi.fn(() => pendingLoad.promise)
		const fixture = await renderInteractive({ load })
		await tick()

		expect(fixture.container.textContent).toContain('Ready to serve')
		const refreshButton = fixture.container.querySelector<HTMLButtonElement>(
			'.plx-workbenchContent__dataHeader button[aria-label="刷新数据"]',
		)
		expect(refreshButton).not.toBeNull()

		await click(refreshButton!)
		expect(load).toHaveBeenCalledOnce()
		expect(refreshButton!.hasAttribute('data-loading')).toBe(true)

		await act(async () => {
			pendingLoad.resolve({ sequence: 2, ok: true, data: { status: 'refreshed-manually' } })
		})
		expect(fixture.container.textContent).toContain('refreshed-manually')
		expect(refreshButton!.hasAttribute('data-loading')).toBe(false)
	})

	it('renders English UI labels in WorkbenchContentSlots when locale is en without leaked Chinese text', async () => {
		window.localStorage.setItem('pluxel-workbench-locale', JSON.stringify('en'))
		const CJK_PATTERN = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

		let observer!: (outcome: WorkbenchContentDataOutcome) => void | Promise<void>
		const subscribe = vi.fn(async (next: typeof observer): Promise<WorkbenchContentDataOutcome> => {
			observer = next
			return { sequence: 1, ok: false, code: 'load_failed' }
		})
		const load = vi.fn().mockResolvedValueOnce({
			sequence: 2,
			ok: true,
			data: {
				status: 'ready',
				inlineFlag: true,
				inlineTags: ['a', 'b'],
				inlineList: ['x', 'y'],
				inlineMap: { one: 1 },
				blockDetails: {
					enabled: false,
					emptyArr: [],
					emptyRec: {},
					emptyObj: {},
					unsupportedVal: 'raw',
				},
			},
		})
		const run = vi
			.fn()
			.mockResolvedValueOnce({ action: { ok: false, code: 'busy' }, data: null })
			.mockResolvedValueOnce({ action: { ok: false, code: 'unknown_action' }, data: null })
			.mockResolvedValueOnce({ action: { ok: false, code: 'invalid_input' }, data: null })
			.mockResolvedValueOnce({ action: { ok: false, code: 'action_failed' }, data: null })
			.mockResolvedValueOnce({ action: { ok: true }, data: null })
		const confirm = vi.fn(async () => true)

		const enPlan: WorkbenchContentPlan = {
			version: 1,
			kind: 'workbench-content',
			document: {
				version: 1,
				blocks: [
					{ type: 'slot', key: 'missingBlock' },
					{
						type: 'paragraph',
						children: [
							{ type: 'slot', key: 'missingInline' },
							{ type: 'text', value: ' ' },
							{ type: 'slot', key: 'inlineFlag' },
							{ type: 'text', value: ' ' },
							{ type: 'slot', key: 'inlineTags' },
							{ type: 'text', value: ' ' },
							{ type: 'slot', key: 'inlineList' },
							{ type: 'text', value: ' ' },
							{ type: 'slot', key: 'inlineMap' },
						],
					},
					{ type: 'slot', key: 'status' },
					{ type: 'slot', key: 'blockDetails' },
					{ type: 'slot', key: 'restart' },
					{ type: 'slot', key: 'save' },
					{ type: 'slot', key: 'edit' },
				],
			},
			slots: [
				{ kind: 'data', key: 'inlineFlag', display: 'inline' },
				{ kind: 'data', key: 'inlineTags', display: 'inline' },
				{ kind: 'data', key: 'inlineList', display: 'inline' },
				{ kind: 'data', key: 'inlineMap', display: 'inline' },
				{ kind: 'data', key: 'status', display: 'block' },
				{ kind: 'data', key: 'blockDetails', display: 'block' },
				{
					kind: 'action',
					key: 'restart',
					display: 'block',
					label: 'Restart',
					input: 'none',
					confirm: 'Restart service?',
				},
				{ kind: 'action', key: 'save', display: 'block', label: 'Save', input: 'embedded' },
				{ kind: 'action', key: 'edit', display: 'block', label: 'Edit', input: 'dialog' },
			],
		}

		const enPresentation: WorkbenchContentPresentation = {
			slots: [
				{
					kind: 'data',
					key: 'inlineFlag',
					display: 'inline',
					field: field({ kind: 'boolean', name: 'inlineFlag', control: 'switch', label: 'Flag' }),
				},
				{
					kind: 'data',
					key: 'inlineTags',
					display: 'inline',
					field: field({
						kind: 'picklist',
						name: 'inlineTags',
						control: 'select',
						label: 'Tags',
						entries: [
							{ value: 'a', label: 'Alpha' },
							{ value: 'b', label: 'Beta' },
						],
					}),
				},
				{
					kind: 'data',
					key: 'inlineList',
					display: 'inline',
					field: {
						kind: 'array',
						name: 'inlineList',
						path: 'inlineList',
						depth: 0,
						meta: { label: 'Items' },
						required: false,
						nullable: false,
						item: field({ kind: 'string', name: 'item', control: 'text', depth: 1 }),
					} as unknown as FieldNode,
				},
				{
					kind: 'data',
					key: 'inlineMap',
					display: 'inline',
					field: {
						kind: 'record',
						name: 'inlineMap',
						path: 'inlineMap',
						depth: 0,
						meta: { label: 'Map' },
						required: false,
						nullable: false,
					} as unknown as FieldNode,
				},
				{ kind: 'data', key: 'status', display: 'block', field: statusField },
				{
					kind: 'data',
					key: 'blockDetails',
					display: 'block',
					field: {
						kind: 'object',
						name: 'blockDetails',
						path: 'blockDetails',
						depth: 0,
						meta: { label: 'Details' },
						required: false,
						nullable: false,
						fields: [
							field({
								kind: 'boolean',
								name: 'enabled',
								control: 'switch',
								label: 'Enabled',
								depth: 1,
							}),
							{
								kind: 'array',
								name: 'emptyArr',
								path: 'blockDetails.emptyArr',
								depth: 1,
								meta: { label: 'List' },
								required: false,
								nullable: false,
							},
							{
								kind: 'record',
								name: 'emptyRec',
								path: 'blockDetails.emptyRec',
								depth: 1,
								meta: { label: 'Records' },
								required: false,
								nullable: false,
							},
							{
								kind: 'object',
								name: 'emptyObj',
								path: 'blockDetails.emptyObj',
								depth: 1,
								meta: { label: 'Nested' },
								required: false,
								nullable: false,
								fields: [],
							},
							{
								kind: 'unsupported',
								name: 'unsupportedVal',
								path: 'blockDetails.unsupportedVal',
								depth: 1,
								meta: { label: 'Opaque' },
								required: false,
								nullable: false,
							},
						],
					} as unknown as FieldNode,
				},
				{
					kind: 'action',
					key: 'restart',
					label: 'Restart',
					input: 'none',
					confirm: 'Restart service?',
				},
				{ kind: 'action', key: 'save', label: 'Save', input: 'embedded', fields: [nameField] },
				{ kind: 'action', key: 'edit', label: 'Edit', input: 'dialog', fields: [titleField] },
			],
		}

		const { container } = await renderInteractive(
			{ subscribe, load, run },
			{ confirm },
			false,
			enPresentation,
			enPlan,
			true,
		)

		// Error state + unavailable slots
		expect(container.textContent).toContain('This content is currently unavailable.')
		expect(container.textContent).toContain('Unavailable')
		expect(container.textContent).toContain('Data unavailable')
		expect(container.textContent).toContain('Failed to load data')
		expect(container.querySelector('button[aria-label="Retry loading Status"]')).not.toBeNull()
		expect(container.querySelector<HTMLFormElement>('form')?.getAttribute('aria-label')).toBe(
			'Save form',
		)

		// Recover into ready state
		await click(
			container.querySelector<HTMLButtonElement>('button[aria-label="Retry loading Status"]')!,
		)
		expect(container.textContent).toContain('Ready to serve')
		expect(container.textContent).toContain('Yes')
		expect(container.textContent).toContain('No')
		expect(container.textContent).toContain('Alpha, Beta')
		expect(container.textContent).toContain('2 items')
		expect(container.textContent).toContain('1 fields')
		expect(container.textContent).toContain('No items')
		expect(container.textContent).toContain('No records')
		expect(container.textContent).toContain('No fields')
		expect(container.textContent).toContain('This value cannot be displayed safely')
		expect(
			container.querySelector(
				'.plx-workbenchContent__dataHeader button[aria-label="Refresh data"]',
			),
		).not.toBeNull()

		// Stale state
		await act(async () => observer({ sequence: 3, ok: false, code: 'load_failed' }))
		expect(container.textContent).toContain('Showing previous data')
		expect(container.textContent).toContain('(stale)')

		// Action failure & success outcomes
		await click(button(container, 'Restart'))
		expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'Cancel' }))
		expect(container.textContent).toContain('Action already in progress. Try again shortly.')

		await click(button(container, 'Restart'))
		expect(container.textContent).toContain('This action is no longer available. Reopen the view.')

		await click(button(container, 'Restart'))
		expect(container.textContent).toContain('Submitted data is invalid.')

		await click(button(container, 'Restart'))
		expect(container.textContent).toContain('Action failed. Please try again.')

		await click(button(container, 'Restart'))
		expect(container.textContent).toContain('Action completed.')

		// Dialog cancel button
		await click(button(container, 'Edit'))
		await nextFrame()
		expect(button(document.body, 'Cancel')).toBeDefined()
		await click(button(document.body, 'Cancel'))

		// Clear stale state by resolving a fresh snapshot, then verify zero Chinese characters
		await act(async () =>
			observer({
				sequence: 4,
				ok: true,
				data: {
					status: 'ready',
					inlineFlag: true,
					inlineTags: ['a', 'b'],
					inlineList: ['x', 'y'],
					inlineMap: { one: 1 },
					blockDetails: {
						enabled: false,
						emptyArr: [],
						emptyRec: {},
						emptyObj: {},
						unsupportedVal: 'raw',
					},
				},
			}),
		)
		expect(container.textContent).not.toMatch(CJK_PATTERN)
		for (const element of container.querySelectorAll('[aria-label], [title]')) {
			expect(element.getAttribute('aria-label') ?? '').not.toMatch(CJK_PATTERN)
			expect(element.getAttribute('title') ?? '').not.toMatch(CJK_PATTERN)
		}
	})
})

describe('WorkbenchContentRenderer static and code-block rendering', () => {
	const heading = 'Redis <script>Markup stays text</script>'
	const documentPlan = {
		version: 1,
		kind: 'workbench-content',
		document: {
			version: 1,
			blocks: [
				{
					type: 'heading',
					level: 1,
					anchor: 'guide',
					children: [{ type: 'text', value: heading }],
				},
				{
					type: 'paragraph',
					children: [
						{
							type: 'link',
							target: { kind: 'fragment', anchor: 'guide' },
							children: [{ type: 'text', value: 'Top' }],
						},
						{
							type: 'link',
							target: { kind: 'https', href: 'https://example.com/docs' },
							children: [{ type: 'text', value: 'Docs' }],
						},
					],
				},
			],
		},
		slots: [],
	} satisfies WorkbenchContentPlan

	it('escapes source text and keeps fragment links scoped to each open Content', () => {
		const container = document.createElement('div')
		container.innerHTML = renderToStaticMarkup(
			<>
				<WorkbenchContentRenderer plan={documentPlan} />
				<WorkbenchContentRenderer plan={documentPlan} />
			</>,
		)

		const headings = [...container.querySelectorAll('h1')]
		expect(headings.map((element) => element.textContent)).toEqual([heading, heading])
		expect(container.querySelector('script')).toBeNull()
		const anchors = headings.map((element) => element.id)
		expect(new Set(anchors).size).toBe(2)
		expect(
			[...container.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')].map((link) => link.hash),
		).toEqual(anchors.map((anchor) => '#' + anchor))
		for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href^="https:"]')) {
			expect(link.target).toBe('_blank')
			expect([...link.relList]).toEqual(expect.arrayContaining(['noopener', 'noreferrer']))
		}
		expect(container.querySelectorAll('a[href^="https:"]')).toHaveLength(2)
	})

	it('renders code blocks with copy buttons that copy raw code text', async () => {
		const writeText = vi.fn(async () => undefined)
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText },
		})

		const rawTs = 'const answer = 42\nconsole.log(answer)'
		const rawPlain = 'plain snippet'
		const codePlan = {
			version: 1,
			kind: 'workbench-content',
			document: {
				version: 1,
				blocks: [
					{ type: 'code', language: 'ts', value: rawTs },
					{ type: 'code', value: rawPlain },
				],
			},
			slots: [],
		} satisfies WorkbenchContentPlan

		const container = document.createElement('div')
		document.body.appendChild(container)
		const root = createRoot(container)
		mounted.add(root)
		await act(async () => {
			root.render(
				<MantineProvider>
					<WorkbenchContentRenderer plan={codePlan} />
				</MantineProvider>,
			)
		})

		const blocks = [...container.querySelectorAll('.plx-workbenchContent__codeBlock')]
		expect(blocks).toHaveLength(2)
		expect(blocks[0]?.querySelector('.plx-workbenchContent__codeLanguage')?.textContent).toBe('ts')
		expect(blocks[1]?.querySelector('.plx-workbenchContent__codeLanguage')).toBeNull()

		const firstCopyButton = blocks[0]?.querySelector<HTMLButtonElement>(
			'button[aria-label="复制代码"]',
		)
		expect(firstCopyButton).not.toBeNull()
		await act(async () => {
			firstCopyButton!.click()
		})
		expect(writeText).toHaveBeenCalledWith(rawTs)
		expect(blocks[0]?.querySelector('button[aria-label="已复制"]')).not.toBeNull()

		window.localStorage.setItem('pluxel-workbench-locale', JSON.stringify('en'))
		await act(async () => {
			root.render(
				<MantineProvider>
					<AppLocaleProvider>
						<WorkbenchContentRenderer plan={codePlan} />
					</AppLocaleProvider>
				</MantineProvider>,
			)
		})

		const enCopyButton = container.querySelectorAll<HTMLButtonElement>(
			'button[aria-label="Copy code"]',
		)[1]
		expect(enCopyButton).toBeDefined()
		await act(async () => {
			enCopyButton!.click()
		})
		expect(writeText).toHaveBeenLastCalledWith(rawPlain)
		expect(container.querySelector('button[aria-label="Copied"]')).not.toBeNull()
	})
})

async function renderInteractive(
	overrides: Partial<Pick<WorkbenchOpenedContentHandle, 'subscribe' | 'load' | 'run'>> = {},
	host: Partial<Pick<WorkbenchContentInteraction, 'confirm' | 'notify'>> = {},
	strict = false,
	formPresentation: WorkbenchContentPresentation = presentation,
	contentPlan: WorkbenchContentPlan = plan,
	withLocaleProvider = false,
) {
	const handle = interactiveHandle({ ...overrides, presentation: formPresentation })
	const controller = new WorkbenchContentController(handle)
	controller.start()
	const interaction: WorkbenchContentInteraction = {
		presentation: formPresentation,
		controller,
		confirm: host.confirm ?? vi.fn(async () => true),
		notify: host.notify ?? vi.fn(),
	}
	const container = document.createElement('div')
	document.body.appendChild(container)
	const root = createRoot(container)
	mounted.add(root)
	const renderer = <WorkbenchContentRenderer interaction={interaction} plan={contentPlan} />
	const content = strict ? <StrictMode>{renderer}</StrictMode> : renderer
	await act(async () => {
		root.render(
			<MantineProvider env="test">
				{withLocaleProvider ? <AppLocaleProvider>{content}</AppLocaleProvider> : content}
			</MantineProvider>,
		)
	})
	return { container, controller, handle, root }
}

function interactiveHandle(
	overrides: Partial<
		Pick<WorkbenchOpenedContentHandle, 'presentation' | 'subscribe' | 'load' | 'run'>
	>,
): WorkbenchOpenedContentHandle {
	return {
		mode: 'interactive',
		presentation,
		subscribe: vi.fn(async () => initialData),
		load: vi.fn(async () => ({ ok: false, code: 'busy' })),
		run: vi.fn(async () => ({ action: { ok: true }, data: null })),
		...overrides,
	} as unknown as WorkbenchOpenedContentHandle
}

function field(
	input:
		| { kind: 'string'; control: 'text'; name?: string; label?: string; depth?: number }
		| { kind: 'boolean'; control: 'switch'; name?: string; label?: string; depth?: number }
		| {
				kind: 'picklist'
				control: 'select'
				name?: string
				label?: string
				depth?: number
				entries: readonly { value: string; label: string }[]
		  }
		| {
				kind: 'object'
				name: string
				label?: string
				depth?: number
				fields: readonly FieldNode[]
		  },
): FieldNode {
	return {
		...input,
		path: input.name ?? '$',
		depth: input.depth ?? 0,
		meta: { label: input.label ?? titleCase(input.name ?? 'value') },
		required: false,
		nullable: false,
	} as FieldNode
}

function titleCase(value: string) {
	return `${value.charAt(0).toUpperCase()}${value.slice(1)}`
}

function button(container: ParentNode, text: string): HTMLButtonElement {
	const match = [...container.querySelectorAll('button')].find(
		(candidate) => candidate.textContent?.trim() === text,
	)
	if (!match) throw new Error(`button not found: ${text}`)
	return match
}

async function click(element: HTMLElement) {
	await act(async () => element.click())
}

async function change(input: HTMLInputElement, value: string) {
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
		setter?.call(input, value)
		input.dispatchEvent(new Event('input', { bubbles: true }))
	})
}

async function submit(form: HTMLFormElement) {
	await act(async () => {
		form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }))
	})
}

async function tick() {
	await act(async () => {
		await Promise.resolve()
		await Promise.resolve()
	})
}

async function nextFrame() {
	await act(async () => {
		await new Promise<void>((resolve) => {
			requestAnimationFrame(() => resolve())
		})
	})
}
