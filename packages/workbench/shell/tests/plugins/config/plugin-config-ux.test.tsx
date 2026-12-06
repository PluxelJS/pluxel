// @vitest-environment jsdom

import { EditorView } from '@codemirror/view'
import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { RuntimeManagementClientProvider } from '@pluxel/services/management/react'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractFormFields } from 'valibot-form'
import * as v from 'valibot'
import { ManagementQueryProvider } from '../../../src/app/managementQuery'
import { ConfigForm } from '../../../src/app/plugins/config/ConfigForm'
import { ConfigYamlEditor } from '../../../src/app/plugins/config/ConfigYamlEditor'
import type { RuntimeManagementClient } from '../../../src/runtime'
import { prepareNativeWorkbenchDom } from '../../fixtures/native-workbench'
import { configSnapshot } from './fixtures'

const owner: PluginNodeAddress = {
	definition: {
		entry: { kind: 'package-root', packageName: '@fixture/multi' },
		exportName: 'MultiConfigPlugin',
	},
	variant: 'default',
}

const cleanups: Array<() => void | Promise<void>> = []
beforeEach(prepareNativeWorkbenchDom)
afterEach(async () => {
	await act(async () => {
		for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
	})
	document.body.replaceChildren()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

function mount(config: Partial<RuntimeManagementClient['config']> = {}) {
	const client = { config } as RuntimeManagementClient
	const container = document.body.appendChild(document.createElement('div'))
	const root = createRoot(container)
	cleanups.push(() => root.unmount())
	return {
		container,
		render: (content: ReactNode) =>
			act(async () => {
				root.render(
					<RuntimeManagementClientProvider client={client}>
						<ManagementQueryProvider>
							<MantineProvider env="test">{content}</MantineProvider>
						</ManagementQueryProvider>
					</RuntimeManagementClientProvider>,
				)
			}),
	}
}

describe('Plugin config multi-section, horizontal TOC, and YAML diagnostics UX', () => {
	it('renders nested Part sections in both rail tree and strip, and switches sections via cross-section TOC search', async () => {
		const sections = [
			{
				path: [] as readonly string[],
				fieldName: 'config',
				fields: extractFormFields(
					v.object({
						serviceName: v.pipe(v.string(), v.title('服务名称')),
					}),
				),
			},
			{
				path: ['sync', 'shardA'] as readonly string[],
				fieldName: 'config',
				fields: extractFormFields(
					v.object({
						batchLimit: v.pipe(v.number(), v.title('批处理上限')),
					}),
				),
			},
			{
				path: ['sync', 'shardB'] as readonly string[],
				fieldName: 'config',
				fields: extractFormFields(
					v.object({
						retryWindow: v.pipe(v.number(), v.title('重试窗口')),
					}),
				),
			},
		]
		const snapshot = configSnapshot({
			serviceName: 'alpha',
			sync: { shardA: { batchLimit: 20 }, shardB: { retryWindow: 5000 } },
		})

		const { container, render } = mount()
		await render(
			<ConfigForm owner={owner} displayName="Multi" snapshot={snapshot} sections={sections} />,
		)

		// Rail tree groups nested Parts under "sync".
		const rail = container.querySelector('.plx-configSectionRail')
		expect(rail).not.toBeNull()
		expect(rail?.textContent).toContain('常规')
		expect(rail?.textContent).toContain('sync')
		expect(rail?.textContent).toContain('shardA')
		expect(rail?.textContent).toContain('shardB')

		// Sticky horizontal TOC strip is visible immediately without expanding an Accordion.
		const tocStrip = container.querySelector('.plx-configTocBar')
		expect(tocStrip).not.toBeNull()
		expect(tocStrip?.textContent).toContain('服务名称')

		// Open TOC search popover and search for a field belonging to another Part section.
		const expandBtn = container.querySelector<HTMLButtonElement>(
			'button[aria-label="展开配置目录与搜索"]',
		)!
		await act(async () => expandBtn.click())

		const searchInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="搜索全部配置项与分区…"]',
		)!
		expect(searchInput).not.toBeNull()
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
				searchInput,
				'重试窗口',
			)
			searchInput.dispatchEvent(new Event('input', { bubbles: true }))
			searchInput.dispatchEvent(new Event('change', { bubbles: true }))
		})

		const matchBtn = Array.from(
			document.querySelectorAll<HTMLButtonElement>('.plx-configTocBar__searchRow'),
		).find((el) => el.textContent?.includes('重试窗口'))
		expect(matchBtn).toBeDefined()
		expect(matchBtn?.textContent).toContain('sync / shardB')

		// Clicking cross-section search result activates the target Part section.
		await act(async () => matchBtn!.click())
		const activeTab = container.querySelector<HTMLButtonElement>(
			'.plx-configSectionRail__item[data-active="true"]',
		)
		expect(activeTab?.textContent).toContain('shardB')
	})

	it('runs live YAML syntax checking and server schema validation inside CodeMirror editor', async () => {
		const validate = vi.fn<RuntimeManagementClient['config']['validate']>().mockResolvedValue({
			ok: false,
			code: 'validation_failed',
			state: 'unchanged',
			message: 'Invalid port',
			readonly: false,
			mode: configSnapshot({}).mode,
			managedInput: { port: 8080 },
			effectiveInput: { port: 8080 },
			sources: [],
			shadowedPaths: [],
			managedRevision: 'config:initial',
			errors: {
				_root: {
					port: [{ path: ['port'], message: 'Port must be <= 65535' }],
				},
			},
		})
		const { container, render } = mount({ validate })
		await render(
			<ConfigYamlEditor
				owner={owner}
				snapshot={configSnapshot({ port: 8080 })}
				onDirtyChange={() => {}}
			/>,
		)

		let view: EditorView | null = null
		await vi.waitFor(() => {
			const cm = container.querySelector<HTMLElement>('.cm-editor')
			view = cm ? EditorView.findFromDOM(cm) : null
			expect(view).not.toBeNull()
		})
		await vi.waitFor(() => expect(view!.state.doc.toString()).toContain('port: 8080'))

		// Trigger L1 YAML syntax error.
		await act(async () => {
			view!.dispatch({
				changes: { from: 0, to: view!.state.doc.length, insert: 'port: [unterminated' },
			})
		})
		await vi.waitFor(() => {
			expect(container.querySelector('.plx-yamlEditor__diagnostics')?.textContent).toContain('YAML')
		})

		// Fix syntax to trigger L2 server schema validation.
		await act(async () => {
			view!.dispatch({
				changes: { from: 0, to: view!.state.doc.length, insert: 'port: 99999' },
			})
		})
		await vi.waitFor(
			() => {
				expect(validate).toHaveBeenCalled()
				expect(container.querySelector('.plx-yamlEditor__diagnostics')?.textContent).toContain(
					'Port must be <= 65535',
				)
			},
			{ timeout: 2500 },
		)
	})
})
