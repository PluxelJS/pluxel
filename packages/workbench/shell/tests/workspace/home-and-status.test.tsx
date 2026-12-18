// @vitest-environment jsdom

import type { PluginStatusSnapshot } from '@pluxel/services/management/client'
import { MantineProvider } from '@mantine/core'
import type { RuntimeUpdateSnapshot } from '@pluxel/host'
import { act, forwardRef, useRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppLocaleProvider } from '../../src/app/frames/AppLocaleProvider'
import { FormToc } from '../../src/app/plugins/config/components/FormToc'
import { ContentOutline } from '../../src/app/plugins/detail/workbench/ContentOutline'
import { OutlineNavigator } from '../../src/app/plugins/detail/workbench/OutlineNavigator'
import type { PluginOverviewSnapshot } from '../../src/app/plugins/pluginOverview'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'
import { controlCatalog, controlNode, controlStatus } from '../fixtures/plugin-controls'
import { prepareReactDom } from '../fixtures/react-dom'

const state = vi.hoisted(() => ({
	overview: undefined as unknown as PluginOverviewSnapshot,
	update: null as RuntimeUpdateSnapshot | null,
	ready: true,
	error: null as string | null,
	meta: null as { protocol: { capabilities: string[] } } | null,
}))

vi.mock('../../src/app/plugins/pluginOverview', () => ({ usePluginOverview: () => state.overview }))
vi.mock('../../src/app/product', () => ({ useRuntimeMeta: () => state.meta }))
vi.mock('../../src/app/runtimeUpdates', () => ({
	useRuntimeUpdates: () => ({ snapshot: state.update, ready: state.ready, error: state.error }),
}))
vi.mock('../../src/app/router/RouterLinkAdapter', () => ({
	RouterLinkAdapter: forwardRef<HTMLAnchorElement, { to: string; children: ReactNode }>(
		({ to, children, ...rest }, ref) => (
			<a ref={ref} href={to} {...rest}>
				{children}
			</a>
		),
	),
}))
vi.mock('valibot-form/web', () => ({ useAutoFormContext: () => ({ sections: [] }) }))

const { HomeIntro, extractLogDetail } = await import('../../src/app/home/HomeIntro')
const { RuntimeUpdateBanner } = await import('../../src/app/workbench/shell/RuntimeUpdateBanner')

const roots: Root[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	for (const cleanup of cleanups.splice(0)) cleanup()
	document.body.replaceChildren()
	state.update = null
	state.ready = true
	state.error = null
	state.meta = null
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe('home attention panel', () => {
	function plugin(
		name: string,
		override: Partial<PluginStatusSnapshot> = {},
	): PluginStatusSnapshot {
		return { ...controlStatus(controlNode(name)), ...override }
	}

	function snapshot(
		plugins: PluginStatusSnapshot[] | null,
		extra: Partial<PluginOverviewSnapshot> = {},
	) {
		state.overview = {
			hasSnapshot: plugins !== null,
			overview: plugins && controlCatalog(plugins),
			isLoading: false,
			isStale: false,
			refetch: vi.fn(async () => {}),
			...extra,
		}
	}

	async function renderHome() {
		prepareNativeWorkbenchDom()
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)
		await act(async () =>
			root.render(
				<MantineProvider env="test">
					<HomeIntro />
				</MantineProvider>,
			),
		)
		const section = container.querySelector('[aria-labelledby="plx-home-attention-title"]')!
		return { container, section }
	}

	it('distinguishes loading, read failure, no plugins and all clear', async () => {
		snapshot(null, { isLoading: true })
		let { container, section } = await renderHome()
		expect(section.querySelector('[role="status"]')?.textContent).toContain('正在读取运行状态')
		expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
		act(() => roots.pop()!.unmount())

		snapshot(null, { error: '连接被拒绝' })
		;({ section } = await renderHome())
		expect(section.textContent).toContain('无法读取运行状态')
		const retry = [...section.querySelectorAll('button')].find((b) => b.textContent === '重试')!
		await act(async () => retry.click())
		expect(state.overview.refetch).toHaveBeenCalledOnce()
		act(() => roots.pop()!.unmount())

		snapshot([])
		;({ section } = await renderHome())
		expect(section.textContent).toContain('尚未注册插件')
		act(() => roots.pop()!.unmount())

		snapshot([
			plugin('alpha'),
			plugin('beta', { desiredState: 'stopped', lifecycleState: 'stopped' }),
		])
		;({ section } = await renderHome())
		expect(section.textContent).toContain('2 个插件的运行状态与期望一致')
	})

	it('links each plugin needing attention and reports a failed runtime update', async () => {
		snapshot([
			plugin('ok'),
			plugin('broken', {
				issues: [{ id: '1', code: 'start_failed', message: 'port in use' }] as never,
				lifecycleState: 'stopped',
			}),
			plugin('waiting', { lifecycleState: 'stopped' }),
		])
		state.meta = { protocol: { capabilities: ['host.policy'] } }
		state.update = {
			sequence: 3,
			state: 'settled',
			outcome: 'restored-previous',
			phase: 'lifecycle',
			durationMs: 10,
			trigger: null,
			error: { message: 'SyntaxError: boom', file: 'src/index.ts', importChain: [] },
		} as unknown as RuntimeUpdateSnapshot
		const { container, section } = await renderHome()
		const rows = [...section.querySelectorAll<HTMLAnchorElement>('.plx-home__attentionRow')]
		expect(rows.map((row) => row.getAttribute('href'))).toEqual([
			'/plugins/v1/package/broken/@fixture/plugin-control',
			'/plugins/v1/package/waiting/@fixture/plugin-control',
		])
		expect(rows[0]!.textContent).toContain('port in use')
		expect(rows[1]!.textContent).toContain('等待启动')
		expect(section.textContent).toContain('1 个异常 · 1 个等待启动')
		expect(section.textContent).toContain('已恢复到上一版本')
		expect(section.textContent).toContain('SyntaxError: boom')
		const metric = container.querySelector<HTMLAnchorElement>(
			'.plx-home__metric[data-tone="attention"]',
		)
		expect(metric?.textContent).toContain('2')
		expect(metric?.getAttribute('href')).toBe('/plugins?filter=attention')
		const runningMetric = container.querySelector<HTMLAnchorElement>(
			'.plx-home__metric[data-tone="running"]',
		)
		expect(runningMetric?.getAttribute('href')).toBe('/plugins?filter=running')
	})
})

describe('RuntimeUpdateBanner', () => {
	it('stays hidden when updates are healthy and surfaces actionable banner on failure', async () => {
		prepareNativeWorkbenchDom()
		const navigate = vi.fn()
		const container = document.body.appendChild(document.createElement('div'))
		const root = createRoot(container)
		roots.push(root)

		const renderBanner = async () => {
			await act(async () => {
				root.render(
					<MantineProvider env="test">
						<AppLocaleProvider>
							<WorkbenchNavigationProvider value={{ navigate, openTab: vi.fn() }}>
								<RuntimeUpdateBanner />
							</WorkbenchNavigationProvider>
						</AppLocaleProvider>
					</MantineProvider>,
				)
			})
		}

		await renderBanner()
		expect(container.querySelector('.plx-updateBanner')).toBeNull()

		state.update = {
			sequence: 1,
			state: 'settled',
			outcome: 'applied',
			phase: null,
			durationMs: 12,
			trigger: null,
			error: null,
		}
		await renderBanner()
		expect(container.querySelector('.plx-updateBanner')).toBeNull()

		const failedSnapshot: RuntimeUpdateSnapshot = {
			sequence: 2,
			state: 'settled',
			outcome: 'restored-previous',
			phase: 'application-reload',
			durationMs: 42,
			trigger: 'src/plugin.ts',
			error: {
				message: 'ReferenceError: foo is not defined',
				file: 'src/plugin.ts',
				importChain: ['src/index.ts', 'src/plugin.ts'],
			},
		}
		state.update = failedSnapshot
		await renderBanner()
		const banner = container.querySelector('.plx-updateBanner')
		expect(banner).not.toBeNull()
		expect(banner?.textContent).toContain('HMR #2')
		expect(banner?.textContent).toContain('ReferenceError: foo is not defined')

		const logsButton = [...banner!.querySelectorAll('button')].find((b) =>
			b.textContent?.includes('查看日志'),
		)!
		await act(async () => logsButton.click())
		expect(navigate).toHaveBeenCalledWith('/logs?level=problems')

		const dismiss = banner!.querySelector<HTMLButtonElement>('[aria-label="暂时收起 HMR 提示"]')!
		await act(async () => dismiss.click())
		expect(container.querySelector('.plx-updateBanner')).toBeNull()

		state.update = { ...failedSnapshot, sequence: 3 }
		await renderBanner()
		expect(container.querySelector('.plx-updateBanner')?.textContent).toContain('HMR #3')
	})
})

describe('Workbench document outline', () => {
	beforeEach(prepareReactDom)

	function setupOutline() {
		const container = document.createElement('div')
		document.body.append(container)
		const root = createRoot(container)
		roots.push(root)
		const render = (children: ReactNode) =>
			act(() => root.render(<MantineProvider env="test">{children}</MantineProvider>))
		return { container, render }
	}

	function Document() {
		const ref = useRef<HTMLDivElement>(null)
		return (
			<div ref={ref}>
				<ContentOutline hostRef={ref} />
				<h2 id="intro" tabIndex={-1}>
					Getting <em>started</em>
				</h2>
				<h3 id="details" tabIndex={-1}>
					Details
				</h3>
			</div>
		)
	}

	it('shows formatted Markdown headings without overflow and focuses their document anchors', () => {
		const { render, container } = setupOutline()
		render(<Document />)
		expect(container.textContent).toContain('Getting started')
		expect(container.textContent).toContain('Details')
		const host = container.querySelector('h2')!.parentElement!
		host.scrollTo = vi.fn()
		act(() => (container.querySelectorAll('button')[1] as HTMLButtonElement).click())
		expect(host.scrollTo).toHaveBeenCalledOnce()
		expect(document.activeElement?.id).toBe('details')
	})

	it('shows configuration anchors when the editor has no scroll overflow', () => {
		const { render, container } = setupOutline()
		const host = document.createElement('div')
		host.innerHTML =
			'<h2 id="section:general" data-config-anchor data-config-anchor-label="General"></h2>'
		document.body.append(host)
		cleanups.push(() => host.remove())
		expect(host.scrollHeight).toBe(host.clientHeight)
		render(
			<FormToc
				sectionIdPrefix="section:"
				fieldIdPrefix="field:"
				scrollHost={host}
				scrollHostVersion={0}
			/>,
		)
		expect(container.textContent).toContain('General')
	})

	it('selects headings in its own document when another open document has the same Markdown heading ids', async () => {
		const { render, container } = setupOutline()
		render(
			<>
				<Document />
				<Document />
			</>,
		)
		await act(async () => {})
		const headings = container.querySelectorAll<HTMLHeadingElement>('h3#details')
		const firstHost = headings[0]!.parentElement!
		const secondHost = headings[1]!.parentElement!
		firstHost.scrollTo = vi.fn()
		secondHost.scrollTo = vi.fn()
		const secondButton = [...secondHost.querySelectorAll<HTMLButtonElement>('button')].find(
			(button) => button.textContent === 'Details',
		)!
		await act(async () => secondButton.click())
		expect(secondHost.scrollTo).toHaveBeenCalledOnce()
		expect(firstHost.scrollTo).not.toHaveBeenCalled()
		expect(document.activeElement).toBe(headings[1])
	})

	it('keeps configuration outline selection inside the explicit scroll host even when another host has the same anchor id', () => {
		const { render, container } = setupOutline()
		const firstHost = document.createElement('div')
		const secondHost = document.createElement('div')
		for (const [host, label] of [
			[firstHost, 'First General'],
			[secondHost, 'Second General'],
		] as const) {
			host.setAttribute('data-config-scroll-root', '')
			host.innerHTML = `<h2 id="section:general" data-config-anchor data-config-anchor-label="${label}"></h2>`
			host.scrollTo = vi.fn()
			document.body.append(host)
			cleanups.push(() => host.remove())
		}
		render(
			<FormToc
				sectionIdPrefix="section:"
				fieldIdPrefix="field:"
				scrollHost={secondHost}
				scrollHostVersion={0}
			/>,
		)
		expect(container.textContent).toContain('Second General')
		expect(container.textContent).not.toContain('First General')
		act(() => container.querySelector<HTMLButtonElement>('button')!.click())
		expect(secondHost.scrollTo).toHaveBeenCalledOnce()
		expect(firstHost.scrollTo).not.toHaveBeenCalled()
	})

	it('keeps active-heading tracking inside the outline scroll container', () => {
		const { render, container } = setupOutline()
		const anchors = [
			{ id: 'one', label: 'One', depth: 1 },
			{ id: 'two', label: 'Two', depth: 1 },
		]
		const outline = (activeId: string) => (
			<OutlineNavigator
				anchors={anchors}
				activeId={activeId}
				onSelect={() => {}}
				placeholder="Search headings"
				emptyLabel="No headings"
			/>
		)
		render(outline('one'))
		const viewport = container.querySelector<HTMLElement>('[role="navigation"]')!
		const button = container.querySelectorAll('button')[1]!
		const scrollIntoView = vi.fn()
		button.scrollIntoView = scrollIntoView
		vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({
			top: 500,
			bottom: 524,
			height: 24,
		} as DOMRect)
		render(outline('two'))
		expect(viewport.scrollTop).toBeGreaterThan(0)
		expect(scrollIntoView).not.toHaveBeenCalled()
		expect(button.getAttribute('aria-current')).toBe('location')
	})

	it('extracts attributed plugin labels and avoids duplicating hints already in primary text or name', () => {
		expect(
			extractLogDetail(
				{
					epoch: 1,
					seq: '1',
					streamId: 'default',
					ts: 0,
					level: 'error',
					category: ['pluxel', 'runtime', 'root-1'],
					name: 'root',
					pluginLabel: 'Orders (@test/orders::OrdersPlugin)',
					pluginReference: 'package:@test/orders::OrdersPlugin',
					msg: 'Sync failed',
					error: { name: 'Error', message: 'connection refused' },
				},
				'Sync failed',
			),
		).toBe('Orders (@test/orders::OrdersPlugin): connection refused')

		expect(
			extractLogDetail(
				{
					epoch: 1,
					seq: '2',
					streamId: 'default',
					ts: 0,
					level: 'error',
					category: ['pluxel', 'runtime', 'root-1'],
					name: 'root',
					pluginReference: 'package:@test/orders::OrdersPlugin',
					msg: 'Plugin lifecycle operation failed (init_failed) [package:@test/orders::OrdersPlugin]: boom',
					error: { name: 'Error', message: 'boom' },
				},
				'Plugin lifecycle operation failed (init_failed) [package:@test/orders::OrdersPlugin]: boom',
			),
		).toBeNull()

		expect(
			extractLogDetail(
				{
					epoch: 1,
					seq: '3',
					streamId: 'default',
					ts: 0,
					level: 'error',
					category: ['pluxel', 'plugins', 'root-1'],
					name: 'Orders (@test/orders::OrdersPlugin)(Orders)',
					pluginLabel: 'Orders (@test/orders::OrdersPlugin)',
					msg: 'Catalog sync failed',
					error: { name: 'Error', message: 'timeout' },
				},
				'Catalog sync failed',
			),
		).toBe('timeout')
	})
})
