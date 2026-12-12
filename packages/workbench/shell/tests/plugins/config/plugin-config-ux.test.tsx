// @vitest-environment jsdom

import { EditorView } from '@codemirror/view'
import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { RuntimeManagementClientProvider } from '@pluxel/services/management/react'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extractFormFields, stringMeta } from 'valibot-form'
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
		expect(document.querySelector('[aria-label="清空搜索"]')).not.toBeNull()
		expect(document.querySelector('.plx-configTocBar__clearBtn')).toBeNull()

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
			secrets: [],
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

	it('filters fields to overrides and dirty edits only, and shows an empty state with quick reset', async () => {
		const fields = extractFormFields(
			v.object({
				serviceName: v.pipe(v.optional(v.string()), v.title('服务名称')),
				timeoutMs: v.pipe(v.optional(v.number()), v.title('超时毫秒')),
				tls: v.pipe(
					v.optional(
						v.object({
							cert: v.pipe(v.optional(v.string()), v.title('证书路径')),
							key: v.pipe(v.optional(v.string()), v.title('私钥路径')),
						}),
					),
					v.title('TLS'),
				),
				metrics: v.pipe(
					v.optional(
						v.object({
							endpoint: v.pipe(v.optional(v.string()), v.title('指标地址')),
						}),
					),
					v.title('指标'),
				),
			}),
		)
		const sections = [{ path: [] as readonly string[], fieldName: 'config', fields }]
		const { container, render } = mount()
		await render(
			<ConfigForm
				owner={owner}
				displayName="Filterable"
				snapshot={configSnapshot({ serviceName: 'alpha', tls: { cert: '/etc/a.pem' } })}
				sections={sections}
			/>,
		)

		// Clean single-section dock renders in compact mode.
		expect(
			container
				.querySelector('.plx-pluginWorkbench__configActionDock')
				?.getAttribute('data-compact'),
		).toBe('true')

		const filterBtn = [...container.querySelectorAll('button')].find(
			(btn) => btn.textContent?.trim() === '仅看已覆盖/已修改',
		)!
		expect(filterBtn).toBeDefined()
		expect(filterBtn.getAttribute('aria-pressed')).toBe('false')

		// Enable overrides-only filter: only saved overrides stay visible.
		await act(async () => filterBtn.click())
		expect(filterBtn.getAttribute('aria-pressed')).toBe('true')
		expect(container.querySelector('input[name="serviceName"]')).not.toBeNull()
		expect(container.querySelector('input[name="tls.cert"]')).not.toBeNull()
		expect(container.querySelector('input[name="timeoutMs"]')).toBeNull()
		expect(container.querySelector('input[name="tls.key"]')).toBeNull()
		expect(container.querySelector('input[name="metrics.endpoint"]')).toBeNull()

		// Disable filter, edit an inherited field, and re-enable: dirty field stays visible.
		await act(async () => filterBtn.click())
		const endpointInput = container.querySelector<HTMLInputElement>(
			'input[name="metrics.endpoint"]',
		)!
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
				endpointInput,
				'http://prom:9090',
			)
			endpointInput.dispatchEvent(new Event('input', { bubbles: true }))
			endpointInput.dispatchEvent(new Event('change', { bubbles: true }))
		})
		await act(async () => filterBtn.click())
		expect(container.querySelector('input[name="metrics.endpoint"]')).not.toBeNull()
		expect(container.querySelector('input[name="serviceName"]')).not.toBeNull()
		expect(container.querySelector('input[name="tls.cert"]')).not.toBeNull()
		expect(container.querySelector('input[name="timeoutMs"]')).toBeNull()

		// When a clean section has no overrides at all, show empty message and quick button to disable filter.
		await render(
			<ConfigForm
				owner={owner}
				displayName="EmptyOverrides"
				snapshot={configSnapshot({})}
				sections={[{ path: ['empty'] as readonly string[], fieldName: 'config', fields }]}
			/>,
		)
		const emptyFilterBtn = [...container.querySelectorAll('button')].find(
			(btn) => btn.textContent?.trim() === '仅看已覆盖/已修改',
		)!
		await act(async () => emptyFilterBtn.click())
		expect(container.textContent).toContain('当前分区没有已覆盖或已修改的字段。')
		const showAllBtn = container.querySelector<HTMLButtonElement>(
			'.plx-pluginWorkbench__filterEmpty button',
		)!
		expect(showAllBtn).not.toBeNull()
		await act(async () => showAllBtn.click())
		expect(emptyFilterBtn.getAttribute('aria-pressed')).toBe('false')
		expect(container.querySelector('input[name="serviceName"]')).not.toBeNull()
	})

	it('previews pending field-level diffs in the dirty popover, masking passwords and labeling removals', async () => {
		const fields = extractFormFields(
			v.object({
				destination: v.pipe(v.optional(v.string()), v.title('目标地址')),
				apiToken: v.pipe(
					v.optional(v.string()),
					v.title('访问令牌'),
					stringMeta({ control: 'password' }),
				),
				ignoreScripts: v.pipe(v.optional(v.boolean(), true), v.title('忽略脚本')),
				tls: v.pipe(
					v.optional(
						v.object({
							cert: v.pipe(v.optional(v.string()), v.title('证书路径')),
						}),
					),
					v.title('TLS'),
				),
			}),
		)
		const { container, render } = mount()
		await render(
			<ConfigForm
				owner={owner}
				displayName="DiffPreview"
				snapshot={configSnapshot({
					destination: 'on-call',
					apiToken: 'old-super-secret',
					ignoreScripts: false,
				})}
				sections={[{ path: [] as readonly string[], fieldName: 'config', fields }]}
			/>,
		)

		const setInput = async (name: string, value: string) => {
			const el = container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
				el.dispatchEvent(new Event('input', { bubbles: true }))
				el.dispatchEvent(new Event('change', { bubbles: true }))
			})
		}

		await setInput('destination', 'dispatch')
		await setInput('apiToken', 'new-super-secret')
		await setInput('tls.cert', '/etc/tls/cert.pem')
		const inheritRadio = container.querySelector<HTMLInputElement>(
			'input[name="ignoreScripts"][value="inherit"]',
		)!
		await act(async () => inheritRadio.click())

		// Open dirty changes preview popover.
		const dirtyTrigger = container.querySelector<HTMLButtonElement>(
			'.plx-pluginWorkbench__dirtyTrigger',
		)!
		expect(dirtyTrigger).not.toBeNull()
		await act(async () => dirtyTrigger.click())

		const popover = document.querySelector('.plx-pluginWorkbench__dirtyPopover')
		expect(popover).not.toBeNull()
		expect(popover?.textContent).toContain('未保存变更预览')
		expect(popover?.textContent).toContain('4 项变更')
		expect(popover?.textContent).toContain('destination')
		expect(popover?.textContent).toContain('"on-call"')
		expect(popover?.textContent).toContain('"dispatch"')
		expect(popover?.textContent).toContain('tls.cert')
		expect(popover?.textContent).toContain('继承/未设置')
		expect(popover?.textContent).toContain('"/etc/tls/cert.pem"')
		expect(popover?.textContent).toContain('ignoreScripts')
		expect(popover?.textContent).toContain('恢复继承')
		// Password values must be masked and never expose raw secret text.
		expect(popover?.textContent).toContain('apiToken')
		expect(popover?.textContent).toContain('••••••••')
		expect(popover?.textContent).not.toContain('old-super-secret')
		expect(popover?.textContent).not.toContain('new-super-secret')

		// Undo button inside popover resets the dirty section.
		const undoBtn = popover?.querySelector<HTMLButtonElement>('button[aria-label^="撤销"]')
		expect(undoBtn).not.toBeNull()
		await act(async () => undoBtn!.click())
		expect(container.querySelector('.plx-pluginWorkbench__dirtyTrigger')).toBeNull()
	})
})
