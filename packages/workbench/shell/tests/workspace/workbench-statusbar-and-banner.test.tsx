// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeUpdateSnapshot } from '@pluxel/services/management/client'
import { AppLocaleProvider } from '../../src/app/frames/AppLocaleProvider'
import { WorkbenchNavigationProvider } from '../../src/app/workbench/context'
import { resolveDocumentTabPresentation } from '../../src/app/workbench/tabPresentation'
import { prepareNativeWorkbenchDom } from '../fixtures/native-workbench'

const updateState = vi.hoisted(() => ({
	snapshot: null as RuntimeUpdateSnapshot | null,
	ready: true,
	error: null as string | null,
}))

vi.mock('../../src/app/runtimeUpdates', () => ({
	useRuntimeUpdates: () => updateState,
}))

const { RuntimeUpdateBanner } = await import('../../src/app/workbench/shell/RuntimeUpdateBanner')

const roots: Root[] = []
afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	updateState.snapshot = null
	updateState.ready = true
	updateState.error = null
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

		// Healthy / no snapshot => nothing rendered
		await renderBanner()
		expect(container.querySelector('.plx-updateBanner')).toBeNull()

		// Applied cleanly => nothing rendered
		updateState.snapshot = {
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

		// Failed / restored => surfaces alert banner with Logs action & dismiss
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
		updateState.snapshot = failedSnapshot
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

		// Dismissing hides sequence 2
		const dismiss = banner!.querySelector<HTMLButtonElement>('[aria-label="暂时收起 HMR 提示"]')!
		await act(async () => dismiss.click())
		expect(container.querySelector('.plx-updateBanner')).toBeNull()

		// Next failed sequence re-surfaces automatically
		updateState.snapshot = { ...failedSnapshot, sequence: 3 }
		await renderBanner()
		expect(container.querySelector('.plx-updateBanner')?.textContent).toContain('HMR #3')
	})
})

describe('resolveDocumentTabPresentation', () => {
	it('localizes built-in route titles live while preserving plugin-specific titles', () => {
		expect(resolveDocumentTabPresentation('t1', '/logs', '日志', '/', 'en').title).toBe('Logs')
		expect(resolveDocumentTabPresentation('t1', '/logs', '日志', '/', 'zh-CN').title).toBe('日志')
		expect(
			resolveDocumentTabPresentation(
				't2',
				'/logs?plugin=package%3Afoo%3A%3ABar',
				'Bar · 日志',
				'/',
				'en',
			).title,
		).toBe('Bar · 日志')
		expect(
			resolveDocumentTabPresentation(
				't3',
				'/__pluxel/workbench/plugin-graph',
				'依赖图',
				'/__pluxel/workbench',
				'en',
			).title,
		).toBe('Dependency Graph')
		expect(
			resolveDocumentTabPresentation('t4', '/plugins/my-plugin', 'My Plugin', '/', 'en').title,
		).toBe('My Plugin')
	})
})
