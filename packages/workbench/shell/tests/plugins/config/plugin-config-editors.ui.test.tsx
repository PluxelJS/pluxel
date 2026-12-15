// @vitest-environment jsdom

import { EditorView } from '@codemirror/view'
import { MantineProvider } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import type { VaultAdminState } from '@pluxel/core/vault'
import type {
	ConfigPresentationResult,
	ConfigResultOk,
	RuntimeManagementClient,
	RuntimeSecurityClient,
} from '@pluxel/services/management/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import * as v from 'valibot'
import { extractFormFields, stringMeta } from 'valibot-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VaultPanel } from '../../../../../services/src/plugins/vault/ui/overview'
import type { VaultCredentialQueries } from '../../../../../services/src/plugins/vault/ui/panels'
import {
	createManagementQueryClient,
	ManagementQueryProvider,
	managementQueryKeys,
} from '../../../src/app/managementQuery'
import { ConfigForm } from '../../../src/app/plugins/config/ConfigForm'
import { ConfigYamlEditor } from '../../../src/app/plugins/config/ConfigYamlEditor'
import {
	writePluginConfig,
	type PluginConfigState,
	usePluginConfig,
} from '../../../src/app/plugins/config/usePluginConfig'
import { RuntimeManagementClientProvider } from '../../../src/runtime'
import { prepareNativeWorkbenchDom } from '../../fixtures/native-workbench'
import { prepareReactDom } from '../../fixtures/react-dom'
import { configSnapshot, savedConfig } from './fixtures'

const mounted: Root[] = []

afterEach(async () => {
	vi.useRealTimers()
	await act(async () => {
		for (const root of mounted.splice(0)) root.unmount()
	})
	Reflect.deleteProperty(document, 'fonts')
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('plugin config queries', () => {
	const follow = vi.fn(async () => ({ [Symbol.dispose]: vi.fn() }))
	const firstOwner = queryOwner('First')
	const secondOwner = queryOwner('Second')

	beforeEach(() => {
		prepareReactDom()
		follow.mockClear()
	})

	it.each(['initial read', 'refetch'])(
		'keeps a confirmed receipt when a stale %s settles and refreshes both plugin views',
		async (phase) => {
			const client = createManagementQueryClient()
			const queryKey = managementQueryKeys.pluginSavedConfig(firstOwner)
			if (phase === 'refetch') client.setQueryData(queryKey, configSnapshot({ enabled: false }))
			const stale = Promise.withResolvers<ConfigResultOk>()
			const read = client
				.fetchQuery({ queryKey, queryFn: () => stale.promise, staleTime: 0 })
				.catch(() => undefined)
			const overview = vi.fn(async () => ({}))
			const graph = vi.fn(async () => ({}))
			await client.fetchQuery({ queryKey: managementQueryKeys.pluginOverview(), queryFn: overview })
			await client.fetchQuery({
				queryKey: managementQueryKeys.pluginDependencyGraph(),
				queryFn: graph,
			})
			const saved = savedConfig({ enabled: true })
			expect(await writePluginConfig(client, firstOwner, async () => saved)).toBe(saved)
			stale.resolve(configSnapshot({ enabled: false }))
			await read
			expect(client.getQueryState(queryKey)).toMatchObject({
				data: saved,
				status: 'success',
				fetchStatus: 'idle',
				error: null,
			})
			await vi.waitFor(() => {
				expect(overview).toHaveBeenCalledTimes(2)
				expect(graph).toHaveBeenCalledTimes(2)
			})
			client.clear()
		},
	)

	it.each(['newer read', 'confirmed write', 'read failure'])(
		'reconciles a read completed before a delayed acknowledgement exactly once (%s)',
		async (outcome) => {
			const client = createManagementQueryClient()
			const queryKey = managementQueryKeys.pluginSavedConfig(firstOwner)
			const ack = Promise.withResolvers<ConfigResultOk>()
			const check = Promise.withResolvers<ConfigResultOk>()
			const receipt = savedConfig({ value: 'mine' })
			const observed = configSnapshot({ value: 'external' }, { managedRevision: 'another' })
			const get = vi
				.fn<() => Promise<ConfigResultOk>>()
				.mockResolvedValueOnce(configSnapshot({ value: 'initial' }))
				.mockResolvedValueOnce(observed)
				.mockReturnValueOnce(check.promise)
			const read = () => client.fetchQuery({ queryKey, queryFn: get, staleTime: 0 })
			await read()
			const request = vi.fn(() => ack.promise)
			const write = writePluginConfig(client, firstOwner, request)
			await read()
			ack.resolve(receipt)
			await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3), { interval: 5 })
			expect(client.getQueryData(queryKey)).toEqual(observed)
			if (outcome === 'read failure') check.reject(new Error('Cannot confirm current revision'))
			else check.resolve(outcome === 'confirmed write' ? receipt : observed)
			expect(await write).toBe(receipt)
			expect(client.getQueryState(queryKey)).toMatchObject({
				data: outcome === 'confirmed write' ? receipt : observed,
				status: outcome === 'read failure' ? 'error' : 'success',
			})
			expect(request).toHaveBeenCalledOnce()
			expect(get).toHaveBeenCalledTimes(3)
			client.clear()
		},
	)

	it('does not repeat matching reads or interrupt a different owner', async () => {
		const client = createManagementQueryClient()
		const first = managementQueryKeys.pluginSavedConfig(firstOwner)
		const second = managementQueryKeys.pluginSavedConfig(secondOwner)
		const ack = Promise.withResolvers<ConfigResultOk>()
		const other = Promise.withResolvers<ConfigResultOk>()
		const receipt = savedConfig({ value: 'mine' })
		const matching = vi.fn(async () =>
			configSnapshot(receipt.managedInput, {
				managedRevision: receipt.managedRevision,
			}),
		)
		const write = writePluginConfig(client, firstOwner, () => ack.promise)
		const pending = client.fetchQuery({ queryKey: second, queryFn: () => other.promise })
		await client.fetchQuery({ queryKey: first, queryFn: matching })
		ack.resolve(receipt)
		expect(await write).toBe(receipt)
		expect(client.getQueryData(first)).toEqual(receipt)
		expect(matching).toHaveBeenCalledOnce()
		other.resolve(configSnapshot({ value: 'other' }))
		expect(await pending).toEqual(client.getQueryData(second))
		client.clear()
	})

	it('rechecks an in-flight read started during the write and fences its late result', async () => {
		const client = createManagementQueryClient()
		const queryKey = managementQueryKeys.pluginSavedConfig(firstOwner)
		const ack = Promise.withResolvers<ConfigResultOk>()
		const late = Promise.withResolvers<ConfigResultOk>()
		const external = configSnapshot({ value: 'external' }, { managedRevision: 'external' })
		const get = vi
			.fn<() => Promise<ConfigResultOk>>()
			.mockReturnValueOnce(late.promise)
			.mockResolvedValueOnce(external)
		const write = writePluginConfig(client, firstOwner, () => ack.promise)
		const read = client.fetchQuery({ queryKey, queryFn: get }).catch(() => undefined)
		const receipt = savedConfig({ value: 'mine' })
		ack.resolve(receipt)
		expect(await write).toBe(receipt)
		late.resolve(configSnapshot({ value: 'outdated' }))
		await read
		expect(get).toHaveBeenCalledTimes(2)
		expect(client.getQueryData(queryKey)).toEqual(external)
		client.clear()
	})

	it('preserves a newer adoption failure even when the revisions did not change', async () => {
		const client = createManagementQueryClient()
		const queryKey = managementQueryKeys.pluginSavedConfig(firstOwner)
		const failure = (message: string) =>
			configSnapshot(
				{},
				{
					application: 'saved-not-applied',
					appliedRevision: null,
					applyFailure: { code: 'listener_failed', message },
				},
			)
		client.setQueryData(queryKey, failure('initial'))
		const ack = Promise.withResolvers<ConfigResultOk>()
		const write = writePluginConfig(client, firstOwner, () => ack.promise)
		const get = vi.fn(async () => failure('external'))
		await client.fetchQuery({ queryKey, queryFn: get, staleTime: 0 })
		const receipt = failure('my attempt')
		ack.resolve(receipt)
		expect(await write).toBe(receipt)
		expect(get).toHaveBeenCalledTimes(2)
		expect(client.getQueryData(queryKey)).toEqual(failure('external'))
		client.clear()
	})

	it('rereads uncertain writes without replacing the original transport failure', async () => {
		const client = createManagementQueryClient()
		const queryKey = managementQueryKeys.pluginSavedConfig(firstOwner)
		const get = vi.fn(async () => configSnapshot({ enabled: false }))
		await client.fetchQuery({ queryKey, queryFn: get })
		const reason = new Error('connection closed during save')
		get.mockRejectedValueOnce(new Error('refresh failed'))
		await expect(
			writePluginConfig(client, firstOwner, async () => {
				throw reason
			}),
		).rejects.toBe(reason)
		expect(get).toHaveBeenCalledTimes(2)
		client.clear()
	})

	it('treats a Plugin without a config schema as an empty config state', async () => {
		const presentation = vi.fn().mockResolvedValue({
			ok: false,
			code: 'presentation_not_found',
			message: 'No config schema is registered for this Plugin node.',
		})
		const get = vi.fn().mockResolvedValue({
			ok: false,
			code: 'config_not_found',
			state: 'unchanged',
			message: 'No config schema is registered for this Plugin node.',
		})
		const client = { config: { presentation, get, follow } } as unknown as RuntimeManagementClient
		const queryClient = createManagementQueryClient()
		let latest: PluginConfigState | undefined

		function Probe() {
			latest = usePluginConfig(firstOwner)
			return null
		}

		const root = createRoot(document.body.appendChild(document.createElement('div')))
		mounted.push(root)
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={queryClient}>
						<Probe />
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
			await Promise.resolve()
		})
		await act(async () => {
			await vi.waitFor(
				() =>
					expect(latest?.data).toMatchObject({
						sections: [],
						snapshot: null,
					}),
				{ interval: 5 },
			)
		})

		expect(latest?.error).toBeUndefined()
		expect(presentation).toHaveBeenCalledOnce()
		expect(get).toHaveBeenCalledOnce()
	})

	it('shares reads by owner and lets authoritative mutation data update every consumer', async () => {
		const presentation = vi
			.fn<RuntimeManagementClient['config']['presentation']>()
			.mockResolvedValue({
				ok: true,
				plan: { version: 3, sections: [] },
			})
		const get = vi.fn().mockResolvedValue(configSnapshot({ enabled: true }))
		const client = { config: { presentation, get, follow } } as unknown as RuntimeManagementClient
		const queryClient = createManagementQueryClient()
		const states: PluginConfigState[] = []

		function Probe() {
			states.push(usePluginConfig(firstOwner))
			return null
		}

		const root = createRoot(document.body.appendChild(document.createElement('div')))
		mounted.push(root)
		await act(async () => {
			root.render(
				<RuntimeManagementClientProvider client={client}>
					<QueryClientProvider client={queryClient}>
						<Probe />
						<Probe />
					</QueryClientProvider>
				</RuntimeManagementClientProvider>,
			)
			await Promise.resolve()
		})
		await act(async () => {
			await vi.waitFor(() => expect(states.at(-1)?.data).toBeDefined(), { interval: 5 })
		})

		expect(presentation).toHaveBeenCalledOnce()
		expect(get).toHaveBeenCalledOnce()
		await act(async () => {
			await writePluginConfig(queryClient, firstOwner, async () => savedConfig({ enabled: false }))
			await vi.waitFor(
				() => expect(states.at(-1)?.data?.snapshot?.managedInput).toEqual({ enabled: false }),
				{ interval: 5 },
			)
		})
	})

	it.each(['owner', 'session'])(
		'waits for both configuration and presentation in a new %s',
		async (boundary) => {
			const secondConfig = Promise.withResolvers<ConfigResultOk>()
			const secondPlan = Promise.withResolvers<ConfigPresentationResult>()
			const client = {
				config: {
					follow,
					presentation: vi
						.fn<RuntimeManagementClient['config']['presentation']>()
						.mockResolvedValueOnce({ ok: true, plan: { version: 3, sections: [] } })
						.mockReturnValueOnce(secondPlan.promise),
					get: vi
						.fn()
						.mockResolvedValueOnce(configSnapshot({ owner: 'first' }))
						.mockReturnValueOnce(secondConfig.promise),
				},
			} as unknown as RuntimeManagementClient
			const firstCache = createManagementQueryClient()
			const nextCache = boundary === 'session' ? createManagementQueryClient() : firstCache
			const nextOwner = boundary === 'session' ? firstOwner : secondOwner
			let latest: PluginConfigState | undefined

			function Probe({ current }: { current: PluginNodeAddress }) {
				latest = usePluginConfig(current)
				return null
			}

			const root = createRoot(document.body.appendChild(document.createElement('div')))
			mounted.push(root)
			const render = (current: PluginNodeAddress, cache: typeof firstCache) =>
				act(async () => {
					root.render(
						<RuntimeManagementClientProvider
							key={cache === firstCache ? 'first' : 'next'}
							client={client}
						>
							<QueryClientProvider client={cache}>
								<Probe current={current} />
							</QueryClientProvider>
						</RuntimeManagementClientProvider>,
					)
				})
			await render(firstOwner, firstCache)
			await act(async () => {
				await vi.waitFor(
					() => expect(latest?.data?.snapshot?.managedInput).toEqual({ owner: 'first' }),
					{ interval: 5 },
				)
			})

			await render(nextOwner, nextCache)
			expect(latest?.loading).toBe(true)
			expect(latest?.data).toBeUndefined()

			await act(async () => {
				secondConfig.resolve(configSnapshot({ owner: 'second' }))
				await vi.waitFor(
					() =>
						expect(
							nextCache.getQueryData(managementQueryKeys.pluginSavedConfig(nextOwner)),
						).toBeDefined(),
					{ interval: 5 },
				)
			})
			expect(latest?.data).toBeUndefined()
			expect(latest?.loading).toBe(true)
			await act(async () => {
				secondPlan.resolve({ ok: true, plan: { version: 3, sections: [] } })
				await vi.waitFor(
					() => expect(latest?.data?.snapshot?.managedInput).toEqual({ owner: 'second' }),
					{ interval: 5 },
				)
			})
		},
	)
})

describe('Plugin config multi-section, horizontal TOC, and YAML diagnostics UX', () => {
	const owner: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/multi' },
			exportName: 'MultiConfigPlugin',
		},
		variant: 'default',
	}

	beforeEach(prepareNativeWorkbenchDom)

	function mountConfig(config: Partial<RuntimeManagementClient['config']> = {}) {
		const client = { config } as RuntimeManagementClient
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		mounted.push(root)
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

		const { container, render } = mountConfig()
		await render(
			<ConfigForm owner={owner} displayName="Multi" snapshot={snapshot} sections={sections} />,
		)

		const rail = container.querySelector('.plx-configSectionRail')
		expect(rail).not.toBeNull()
		expect(rail?.textContent).toContain('常规')
		expect(rail?.textContent).toContain('sync')
		expect(rail?.textContent).toContain('shardA')
		expect(rail?.textContent).toContain('shardB')

		const tocStrip = container.querySelector('.plx-configTocBar')
		expect(tocStrip).not.toBeNull()
		expect(tocStrip?.textContent).toContain('服务名称')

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

		await act(async () => matchBtn!.click())
		const activeTab = container.querySelector<HTMLButtonElement>(
			'.plx-configSectionRail__item[data-active="true"]',
		)
		expect(activeTab?.textContent).toContain('shardB')
	})

	it('runs live YAML syntax checking and server schema validation inside CodeMirror editor', async () => {
		await Promise.all([
			import('../../../src/app/plugins/config/YamlCodeEditor'),
			import('@pluxel/host/config-yaml'),
		])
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
		const { container, render } = mountConfig({ validate })
		await render(
			<ConfigYamlEditor
				owner={owner}
				snapshot={configSnapshot({ port: 8080 })}
				onDirtyChange={() => {}}
			/>,
		)

		let view: EditorView | null = null
		await act(async () => {
			await vi.waitFor(
				() => {
					const cm = container.querySelector<HTMLElement>('.cm-editor')
					view = cm ? EditorView.findFromDOM(cm) : null
					expect(view).not.toBeNull()
					expect(view!.state.doc.toString()).toContain('port: 8080')
				},
				{ interval: 5 },
			)
		})

		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		async function edit(text: string) {
			await act(async () => {
				view!.dispatch({ changes: { from: 0, to: view!.state.doc.length, insert: text } })
			})
			await act(async () => {
				await vi.advanceTimersByTimeAsync(600)
			})
		}

		await edit('port: [unterminated')
		expect(container.querySelector('.plx-yamlEditor__diagnostics')?.textContent).toContain('YAML')
		expect(validate).not.toHaveBeenCalled()
		await edit('port: 99999')
		expect(container.querySelector('.plx-yamlEditor__diagnostics')?.textContent).toContain(
			'Port must be <= 65535',
		)

		const late = Promise.withResolvers<ConfigResultOk>()
		validate.mockReturnValueOnce(late.promise).mockResolvedValueOnce({
			ok: false,
			code: 'node_unavailable',
			state: 'unchanged',
			message: 'Node stopped',
		})
		await edit('port: 8081')
		await edit('port: 8082')
		await act(async () => late.resolve(configSnapshot({ port: 8081 })))
		expect(container.textContent).toContain('Node stopped')
		expect(container.textContent).not.toContain('校验通过')

		validate.mockRejectedValueOnce(new Error('Connection lost'))
		await edit('port: 8083')
		expect(container.textContent).toContain('Connection lost')
		expect(container.textContent).not.toContain('校验通过')
		validate.mockResolvedValueOnce(configSnapshot({ port: 8084 }))
		await edit('port: 8084')
		expect(container.textContent).toContain('校验通过')
		expect(container.textContent).not.toContain('Connection lost')
		validate.mockResolvedValueOnce({
			ok: false,
			code: 'revision_conflict',
			state: 'unchanged',
			message: 'Reload',
			managedRevision: 'external',
		})
		await edit('port: 8085')
		expect(container.textContent).toContain('放弃草稿并加载最新')
		expect(container.textContent).not.toContain('校验通过')
		expect(view!.state.doc.toString()).toContain('8085')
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
		const { container, render } = mountConfig()
		await render(
			<ConfigForm
				owner={owner}
				displayName="Filterable"
				snapshot={configSnapshot({ serviceName: 'alpha', tls: { cert: '/etc/a.pem' } })}
				sections={sections}
			/>,
		)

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

		await act(async () => filterBtn.click())
		expect(filterBtn.getAttribute('aria-pressed')).toBe('true')
		expect(container.querySelector('input[name="serviceName"]')).not.toBeNull()
		expect(container.querySelector('input[name="tls.cert"]')).not.toBeNull()
		expect(container.querySelector('input[name="timeoutMs"]')).toBeNull()
		expect(container.querySelector('input[name="tls.key"]')).toBeNull()
		expect(container.querySelector('input[name="metrics.endpoint"]')).toBeNull()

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
		const { container, render } = mountConfig()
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
		expect(popover?.textContent).toContain('apiToken')
		expect(popover?.textContent).toContain('••••••••')
		expect(popover?.textContent).not.toContain('old-super-secret')
		expect(popover?.textContent).not.toContain('new-super-secret')

		const undoBtn = popover?.querySelector<HTMLButtonElement>('button[aria-label^="撤销"]')
		expect(undoBtn).not.toBeNull()
		await act(async () => undoBtn!.click())
		expect(container.querySelector('.plx-pluginWorkbench__dirtyTrigger')).toBeNull()
	})
})

describe('VaultPanel', () => {
	const vault: VaultAdminState = {
		backend: 'encrypted',
		writable: true,
		present: true,
		unlocked: false,
		unlockedBy: null,
		hostIdentityPresent: false,
		deploy: { env: 'DEPLOY_KEY', identityPresent: false, recipients: [] },
	}

	beforeEach(() => {
		prepareReactDom()
		Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true })
	})

	function createVaultApi(): RuntimeSecurityClient['vault'] {
		return {
			scopes: vi.fn(async () => []),
			unlock: vi.fn(),
			metadata: vi.fn(),
			ensureHostKey: vi.fn(),
			generateVaultDeployKey: vi.fn(),
			setDeployRecipients: vi.fn(),
			rotateDataKey: vi.fn(),
			rotateHostKey: vi.fn(),
			provision: vi.fn(),
		}
	}

	it('loads recipients when unlock becomes observable, masks the new identity, and disables writes on sealed Vaults', async () => {
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		mounted.push(root)
		const unlocked: VaultAdminState = {
			...vault,
			unlocked: true,
			deploy: { ...vault.deploy, recipients: ['age1existing'] },
		}
		const api = {
			...createVaultApi(),
			unlock: vi.fn(async () => unlocked),
			generateVaultDeployKey: vi.fn(async () => ({
				privateKey: 'AGE-SECRET-example',
				publicKey: 'age1new',
				envName: 'DEPLOY_KEY',
			})),
			setDeployRecipients: vi.fn(async () => unlocked),
		}
		const render = (state: VaultAdminState) =>
			root.render(
				<MantineProvider env="test">
					<VaultPanel vault={state} api={api} refresh={async () => render(unlocked)} />
				</MantineProvider>,
			)
		const button = (text: string) =>
			[...container.querySelectorAll('button')].find((item) => item.textContent === text)!
		await act(async () => render(vault))
		const recipients = () => container.querySelector('textarea')!
		expect(recipients().disabled).toBe(true)
		await act(async () => button('解锁 Vault').click())
		expect(recipients().value).toBe('age1existing')
		expect(button('保存接收者').disabled).toBe(true)
		await act(async () => button('生成部署密钥').click())
		expect(container.querySelector<HTMLInputElement>('input[value="age1new"]')).not.toBeNull()
		expect(
			container.querySelector<HTMLInputElement>('input[value="AGE-SECRET-example"]')?.type,
		).toBe('password')
		await act(async () => button('将公钥加入接收者').click())
		expect(recipients().value).toBe('age1existing\nage1new')
		await act(async () => button('保存接收者').click())
		expect(api.setDeployRecipients).toHaveBeenCalledExactlyOnceWith(['age1existing', 'age1new'])
		await act(async () => render({ ...unlocked, backend: 'sealed', writable: false }))
		expect(recipients().disabled).toBe(true)
		expect(button('保存接收者').disabled).toBe(true)
	})

	it('shows a scope lookup failure and only shows the empty state after a successful lookup', async () => {
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		mounted.push(root)
		const api = createVaultApi()
		const refetch = vi.fn(async () => [])
		const empty = {
			status: 'success',
			data: [],
			error: null,
			isPending: false,
			isFetching: false,
			isStale: false,
			refetch,
			invalidate: vi.fn(),
		} as const
		const refresh = vi.fn(async (): Promise<void> => {})
		const render = (scopes: VaultCredentialQueries['scopes']) =>
			root.render(
				<MantineProvider env="test">
					<VaultPanel
						vault={vault}
						api={api}
						refresh={refresh}
						credentials={{ scopes, plugins: empty }}
					/>
				</MantineProvider>,
			)

		await act(async () =>
			render({
				...empty,
				status: 'error',
				data: undefined,
				error: new Error('Scope lookup rejected'),
				isStale: true,
			}),
		)
		expect(container.querySelector('[role="alert"]')?.textContent).toContain(
			'Scope lookup rejected',
		)
		expect(container.textContent).not.toContain('当前暂无 Vault 作用域。')
		const retry = [...container.querySelectorAll('button')].find(
			({ textContent }) => textContent === '重试',
		)
		await act(async () => retry?.click())
		expect(refetch).toHaveBeenCalledOnce()

		await act(async () => render(empty))
		expect(container.querySelector('[role="alert"]')).toBeNull()
		expect(container.textContent).toContain('当前暂无 Vault 作用域。')
	})
})

function queryOwner(exportName: string): PluginNodeAddress {
	return {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/config-query' },
			exportName,
		},
		variant: 'default',
	}
}
