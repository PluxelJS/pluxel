// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type {
	PluginDependencyGraphSnapshot,
	RuntimeManagementClient,
} from '@pluxel/services/management/client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ManagementQueryProvider } from '../../../src/app/managementQuery'
import { PluginGraphScreen } from '../../../src/app/plugin-graph/PluginGraphScreen'
import { buildPluginGraphEdgeHref } from '../../../src/app/plugin-graph/pluginGraphRoute'
import { WorkbenchNavigationProvider } from '../../../src/app/workbench/context'
import { RuntimeManagementClientProvider } from '../../../src/runtime'
import { controlNode, controlStatus } from '../../fixtures/plugin-controls'
import { prepareReactDom } from '../../fixtures/react-dom'

const consumer = controlNode('Consumer')
const provider = controlNode('Provider')
const inactive = controlNode('Inactive')
const optional = {
	consumer,
	requirement: provider.definition,
	resolution: { state: 'resolved', provider, via: 'direct' },
	mode: 'optional',
	effective: true,
} as const
const declared = {
	consumer: inactive,
	requirement: controlNode('Missing').definition,
	resolution: { state: 'unresolved' },
	mode: 'required',
	effective: false,
} as const
const graph = {
	nodes: [consumer, provider, inactive].map((node) => ({
		status: controlStatus(node),
		effective: node !== inactive,
	})),
	edges: [optional, declared],
} satisfies PluginDependencyGraphSnapshot

let root: Root

afterEach(async () => {
	await act(async () => root.unmount())
	document.body.replaceChildren()
	vi.unstubAllGlobals()
})

async function mount(
	edge: typeof optional | typeof declared,
	initial: PluginDependencyGraphSnapshot = graph,
) {
	prepareReactDom()
	root = createRoot(document.body.appendChild(document.createElement('div')))
	const first = Promise.withResolvers<PluginDependencyGraphSnapshot>()
	const read = vi
		.fn()
		.mockReturnValueOnce(first.promise)
		.mockResolvedValue({
			...graph,
			nodes: [...graph.nodes, { status: controlStatus(controlNode('Refreshed')), effective: true }],
		})
	const client = { dependencies: { graph: read } } as unknown as RuntimeManagementClient
	const navigate = (target: typeof edge) =>
		act(async () =>
			root.render(
				<MantineProvider env="test">
					<RuntimeManagementClientProvider client={client}>
						<ManagementQueryProvider>
							<WorkbenchNavigationProvider value={{ navigate: vi.fn(), openTab: vi.fn() }}>
								<PluginGraphScreen pathname={buildPluginGraphEdgeHref(target)} />
							</WorkbenchNavigationProvider>
						</ManagementQueryProvider>
					</RuntimeManagementClientProvider>
				</MantineProvider>,
			),
		)
	await navigate(edge)
	expect(document.body.textContent).toContain('加载依赖图')
	await act(async () => {
		first.resolve(initial)
		await vi.waitFor(() => expect(inspector()).toBeTruthy(), { interval: 5 })
	})
	return navigate
}

const inspector = () => document.querySelector('aside')?.textContent
const issueFilter = () =>
	document.querySelector<HTMLButtonElement>('.plx-pluginGraphToolbar button[aria-pressed]')!
const radio = (value: string) =>
	document.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!

it('lets a user filter out the linked edge and follows the next link on the same screen', async () => {
	const navigate = await mount(optional)
	expect(inspector()).toContain('Provider')
	await act(async () => radio('required').click())
	expect(radio('required').checked).toBe(true)
	expect(radio('effective').checked).toBe(true)
	expect(inspector()).toBeUndefined()

	await navigate(declared)
	expect(radio('declaration').checked).toBe(true)
	expect(radio('required').checked).toBe(true)
	expect(inspector()).toContain('Missing')
	const problems = issueFilter()
	await act(async () => problems.click())
	expect(problems.getAttribute('aria-pressed')).toBe('true')
	await navigate(optional)
	expect(inspector()).toContain('Provider')
	expect(radio('all').checked).toBe(true)
	expect(problems.getAttribute('aria-pressed')).toBe('false')
})

it('reveals a declaration after loading but respects a later switch to the effective graph', async () => {
	await mount(declared)
	expect(radio('declaration').checked).toBe(true)
	expect(inspector()).toContain('Missing')
	await act(async () => radio('effective').click())
	expect(radio('effective').checked).toBe(true)
	expect(inspector()).toBeUndefined()
	await act(async () => {
		document.querySelector<HTMLButtonElement>('button[aria-label="刷新依赖图"]')!.click()
		await vi.waitFor(() => expect(document.body.textContent).toContain('3 个节点 · 1 条关系'), {
			interval: 5,
		})
	})
	expect(radio('effective').checked).toBe(true)
	expect(inspector()).toBeUndefined()
})

it('keeps only direct neighbours of an issue and lets users clear an empty filter', async () => {
	const upstream = { ...optional, consumer: inactive, effective: false }
	await mount(declared, { ...graph, edges: [declared, upstream, optional] })
	await act(async () => issueFilter().click())
	expect(document.body.textContent).toContain('2 个节点 · 1 条关系')
	await act(async () => radio('effective').click())
	expect(issueFilter()?.getAttribute('aria-pressed')).toBe('true')
	await act(async () => issueFilter().click())
	expect(document.body.textContent).toContain('2 个节点 · 1 条关系')
})
