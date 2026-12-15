// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import { act, createRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { describePluginStatus } from '../../../src/app/plugins/pluginOverviewModel'
import { SearchBar } from '../../../src/app/plugins/catalog/components/SearchBar'
import {
	PluginOrganizer,
	type GroupConfig,
	type PluginStatuses,
} from '../../../src/app/plugins/catalog/organizer/PluginOrganizer'
import {
	SortableRow,
	type SortableRowProps,
} from '../../../src/app/plugins/catalog/organizer/components/SortableRow'
import {
	DENSITY,
	FILTERED_FLAT_VIRTUALIZE_THRESHOLD,
} from '../../../src/app/plugins/catalog/organizer/constants'
import { usePluginSelectionController } from '../../../src/app/plugins/catalog/organizer/usePluginSelectionController'
import { prepareReactDom } from '../../fixtures/react-dom'

const roots: Root[] = []

beforeEach(() => {
	prepareReactDom()
	if (typeof Element.prototype.scrollTo !== 'function') {
		Element.prototype.scrollTo = function scrollTo(
			options?: ScrollToOptions | number,
			y?: number,
		): void {
			if (typeof options === 'number') {
				;(this as HTMLElement).scrollTop = y ?? 0
				return
			}
			;(this as HTMLElement).scrollTop = options?.top ?? 0
		}
	}
	if (typeof Element.prototype.scrollIntoView !== 'function') {
		Element.prototype.scrollIntoView = () => {}
	}
})

afterEach(async () => {
	await act(async () => {
		for (const root of roots.splice(0)) root.unmount()
	})
	document.body.replaceChildren()
	window.localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

async function mountMantine(content: ReactNode, width = '260px') {
	const container = document.body.appendChild(document.createElement('div'))
	container.style.width = width
	const root = createRoot(container)
	roots.push(root)
	await act(async () => {
		root.render(<MantineProvider env="test">{content}</MantineProvider>)
	})
	return container
}

describe('plugin catalog controls', () => {
	const name = 'AccountManagementPlugin'
	const pid = 'v1/package/AccountManagementPlugin/@fixture/accounts'
	const status = {
		...buildStatuses(4)['plugin-003']!,
		id: pid,
		name,
		definitionLabel: '@fixture/accounts',
		exportName: 'AccountManagementPlugin',
		reference: 'package:@fixture/accounts::AccountManagementPlugin',
		executionBadge: {
			label: '宿主重载',
			tone: 'orange' as const,
			description: '宿主重载 · Vite 固定插件 · 构建模块；应用装配或此插件变化时重建宿主',
		},
	}

	it('keeps selection separate from the name link and exposes status and diagnostics on the compact row', async () => {
		const onSelect = vi.fn()
		const props: SortableRowProps = {
			pid,
			status,
			selected: false,
			active: false,
			focused: false,
			onSelect,
			dragDisabled: false,
			dh: DENSITY.ultra,
			sortableId: pid,
		}
		const container = await mountMantine(
			<SortableRow
				{...props}
				status={{
					...status,
					recentUpdateWarning: {
						label: '上次更新失败',
						tone: 'yellow',
						description: '上次更新失败',
					},
				}}
			/>,
		)
		const row = container.querySelector('[role="listitem"]')!
		const link = row.querySelector<HTMLAnchorElement>('a')!
		const execution = row.querySelector<HTMLElement>('[aria-label="宿主重载"]')!
		expect(row.textContent).toBe(name)
		expect(link.getAttribute('href')).toBe(`/plugins/${pid}`)
		expect(row.querySelector('[aria-label="运行中"]')).not.toBeNull()
		expect(row.querySelector('[aria-label="上次更新失败"]')).not.toBeNull()
		await act(async () => {
			row.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }))
		})
		expect(onSelect).toHaveBeenCalledExactlyOnceWith(expect.anything(), pid, 'click')
		await act(async () => link.focus())
		expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(name)
		await act(async () => execution.focus())
		const tooltips = [...document.querySelectorAll('[role="tooltip"]')]
		expect(tooltips.map((tooltip) => tooltip.textContent?.trim())).toContainEqual(
			expect.stringContaining(status.executionBadge.description),
		)
	})

	it('exposes status totals and gives status filtering and search clearing separate actions', async () => {
		const change = vi.fn()
		const toggle = vi.fn()
		const reset = vi.fn()
		const container = await mountMantine(
			<SearchBar
				value="runtime"
				onChange={change}
				inputRef={createRef<HTMLInputElement>()}
				statusFilter={{ running: true, stopped: false, unavailable: true }}
				statusCounts={{ running: 2, stopped: 11, unavailable: 1 }}
				onToggleStatus={toggle}
				onResetStatusFilter={reset}
				hasActiveStatusFilter
			/>,
		)
		const control = (label: string) =>
			container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
		expect(control('运行中 2 个').getAttribute('aria-pressed')).toBe('true')
		const stopped = control('已停止 11 个')
		expect(stopped.getAttribute('aria-pressed')).toBe('false')
		expect(control('不可用 1 个').getAttribute('aria-pressed')).toBe('true')
		await act(async () => stopped.click())
		expect(toggle).toHaveBeenCalledExactlyOnceWith('stopped')
		await act(async () => control('清空搜索').click())
		expect(change).toHaveBeenCalledExactlyOnceWith('')
		expect(reset).not.toHaveBeenCalled()
		await act(async () => control('恢复全部状态筛选').click())
		expect(reset).toHaveBeenCalledOnce()
	})
})

describe('usePluginSelectionController', () => {
	let host: HTMLDivElement
	let selection: ReturnType<typeof usePluginSelectionController>
	const move = vi.fn()
	const groups = [
		{ groupId: 'hidden', name: 'Hidden', pluginIds: ['b', 'c'] },
		{ groupId: 'visible', name: 'Visible', pluginIds: ['d', 'e'] },
	]

	function Fixture() {
		selection = usePluginSelectionController({
			activeId: null,
			allIds: ['a', 'b', 'c', 'd', 'e'],
			visibleGroups: groups,
			collapsedGroups: { hidden: true },
			ungroupedDisplayOrder: ['a'],
			onMoveSelection: move,
			onMoveToUngrouped: vi.fn(),
			locked: false,
		})
		return (
			<div
				role="listbox"
				aria-label="插件"
				ref={selection.containerRef}
				tabIndex={0}
				onKeyDown={selection.handleKeyDown}
			>
				<button type="button" onClick={move}>
					展开分组
				</button>
				<a href="#plugin">插件</a>
			</div>
		)
	}

	beforeEach(async () => {
		host = document.createElement('div')
		document.body.append(host)
		const root = createRoot(host)
		roots.push(root)
		move.mockClear()
		await act(async () => root.render(<Fixture />))
	})

	async function key(target: Element, pressedKey: string, init: KeyboardEventInit = {}) {
		const event = new KeyboardEvent('keydown', {
			key: pressedKey,
			bubbles: true,
			cancelable: true,
			...init,
		})
		await act(async () => {
			target.dispatchEvent(event)
		})
		return event
	}

	it('skips collapsed rows for keyboard focus, range selection and select all', async () => {
		const list = host.firstElementChild!
		await key(list, 'Home')
		await key(list, 'ArrowDown', { shiftKey: true })
		expect(selection.focusedId).toBe('d')
		expect(selection.selectedIds).toEqual(['a', 'd'])
		await key(list, 'a', { ctrlKey: true })
		expect(selection.selectedIds).toEqual(['a', 'd', 'e'])
	})

	it('leaves button and link Enter/Space to their own native interaction', async () => {
		for (const element of [host.querySelector('button')!, host.querySelector('a')!]) {
			for (const keyName of ['Enter', ' ']) {
				const event = await key(element, keyName)
				expect(event.defaultPrevented).toBe(false)
			}
		}
		expect(selection.selectedIds).toEqual([])
	})
})

function buildStatuses(count: number): PluginStatuses {
	const statuses: PluginStatuses = {}
	for (let index = 0; index < count; index += 1) {
		const pluginId = `plugin-${String(index).padStart(3, '0')}`
		const exportName = `Plugin${String(index).padStart(3, '0')}`
		const packageName = `@fixture/${pluginId}`
		const facts = {
			availability: index % 7 === 0 ? 'unavailable' : 'available',
			desiredState: index % 3 === 0 ? 'running' : 'stopped',
			lifecycleState: index % 3 === 0 ? 'running' : 'stopped',
		} as const
		statuses[pluginId] = {
			id: pluginId,
			address: {
				definition: {
					entry: { kind: 'package-root', packageName },
					exportName,
				},
				variant: 'default',
			},
			reference: `package:${packageName}::${exportName}`,
			name: `Plugin ${String(index).padStart(3, '0')}`,
			definitionLabel: packageName,
			packageName,
			exportName,
			recentUpdateSearchTerms: [],
			executionSearchTerms: index % 5 === 0 ? ['vite', 'definition-hmr'] : ['application-bundle'],
			...facts,
			autoStart: index % 2 === 0,
			presentation: describePluginStatus({ ...facts, issues: [] }),
		}
	}
	return statuses
}

async function renderOrganizer(props: {
	statuses: PluginStatuses
	initialGroups?: GroupConfig[]
	filterQuery?: string
	activeId?: string | null
	selectedIds?: string[]
	onSelectedIdsChange?: (ids: string[]) => void
	onQuickAction?: SortableRowProps['onQuickAction']
	busyIds?: ReadonlySet<string>
	onGroupsChange?: (groups: GroupConfig[]) => void
	onResetGroups?: () => void
	clicked?: Array<{ to: string }>
}) {
	const container = document.createElement('div')
	container.style.height = '480px'
	container.style.width = '360px'
	document.body.appendChild(container)
	const root = createRoot(container)
	roots.push(root)

	const LinkComponent = ({
		to,
		children,
		onClick,
		...rest
	}: {
		to: string
		children: ReactNode
	} & Omit<ComponentPropsWithoutRef<'a'>, 'href'>) => (
		<a
			href={to}
			{...rest}
			onClick={(event) => {
				event.preventDefault()
				props.clicked?.push({ to })
				onClick?.(event)
			}}
		>
			{children}
		</a>
	)

	function ControlledOrganizer() {
		const [groups, setGroups] = useState(props.initialGroups ?? [])
		return (
			<PluginOrganizer
				statuses={props.statuses}
				groups={groups}
				onGroupsChange={(next) => {
					setGroups(next)
					props.onGroupsChange?.(next)
				}}
				onResetGroups={props.onResetGroups}
				filterQuery={props.filterQuery}
				activeId={props.activeId}
				selectedIds={props.selectedIds}
				onSelectedIdsChange={props.onSelectedIdsChange}
				onQuickAction={props.onQuickAction}
				busyIds={props.busyIds}
				LinkComponent={LinkComponent}
			/>
		)
	}

	await act(async () => {
		root.render(
			<MantineProvider env="test">
				<div style={{ height: '480px' }}>
					<ControlledOrganizer />
				</div>
			</MantineProvider>,
		)
	})

	await act(async () => {
		await Promise.resolve()
	})

	return container
}

describe('PluginOrganizer virtualization and group editing', () => {
	it('keeps quick actions and pending state on virtualized search results', async () => {
		const onQuickAction = vi.fn()
		const count = FILTERED_FLAT_VIRTUALIZE_THRESHOLD + 1
		const container = await renderOrganizer({
			statuses: buildStatuses(count),
			filterQuery: 'plugin',
			onQuickAction,
			busyIds: new Set(['plugin-001']),
		})
		const viewport = container.querySelector('[data-virtual-scroll="true"]')!
		expect(viewport.querySelectorAll('[data-plugin-row="true"]').length).toBeLessThan(count)
		const startButton = (id: string) =>
			viewport.querySelector<HTMLButtonElement>(
				`[data-plugin-id="${id}"] button[aria-label="启动插件"]`,
			)!
		expect(startButton('plugin-001').disabled).toBe(true)
		await act(async () => startButton('plugin-002').click())
		expect(onQuickAction).toHaveBeenCalledExactlyOnceWith('plugin-002', 'start')
	})

	it('keeps ungrouped browse mode unflattened when no filtering is active', async () => {
		const statuses = buildStatuses(12)
		const container = await renderOrganizer({ statuses })

		const rows = container.querySelectorAll('[data-plugin-row="true"]')
		expect(rows.length).toBe(12)
		expect(container.textContent).not.toContain('平铺结果')
	}, 30_000)

	it('preserves grouped browse mode when no filtering is active', async () => {
		const statuses = buildStatuses(6)
		const container = await renderOrganizer({
			statuses,
			initialGroups: [
				{ groupId: 'group-a', name: 'Alpha', pluginIds: ['plugin-001', 'plugin-002'] },
			],
		})

		expect(container.textContent).toContain('未分组')
		expect(container.textContent).toContain('插件分类')
		expect(container.textContent).toContain('Alpha')
		expect(container.textContent).not.toContain('新建分组')
		expect(container.querySelector('[role="group"][aria-label="分组 Alpha"]')).not.toBeNull()
		expect(container.querySelectorAll('[data-plugin-row="true"]')).toHaveLength(6)
	})

	it('restores selection and skips persistence when a keyboard drag is cancelled', async () => {
		const onGroupsChange = vi.fn()
		const container = await renderOrganizer({ statuses: buildStatuses(3), onGroupsChange })
		const handle = container.querySelector<HTMLButtonElement>('[data-drag-handle]')!
		const previous = document.body.style.userSelect
		try {
			document.body.style.userSelect = 'text'
			await act(async () => {
				handle.focus()
				handle.dispatchEvent(
					new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }),
				)
				await new Promise((resolve) => setTimeout(resolve, 0))
			})
			expect(document.body.style.userSelect).toBe('none')
			await act(async () => {
				document.dispatchEvent(
					new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }),
				)
			})
			expect(document.body.style.userSelect).toBe('text')
			expect(onGroupsChange).not.toHaveBeenCalled()
		} finally {
			document.body.style.userSelect = previous
		}
	})

	it('keeps an unconfigured catalog flat and allows creating the first group', async () => {
		const changes: GroupConfig[][] = []
		const container = await renderOrganizer({
			statuses: buildStatuses(3),
			onGroupsChange: (groups) => {
				changes.push(groups)
			},
		})
		expect(container.textContent).toContain('全部插件')
		expect(container.textContent).not.toContain('插件分类')
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="编辑分组"]')!.click()
		})
		const button = (label: string) =>
			[...document.querySelectorAll<HTMLButtonElement>('button')].find(
				(candidate) => candidate.textContent === label,
			)!
		await act(async () => {
			button('新增分组').click()
		})
		await act(async () => {
			button('保存').click()
		})
		expect(changes.at(-1)).toEqual([
			{ groupId: expect.stringMatching(/^manual:/), name: '新分组', pluginIds: [] },
		])
	})

	it('deletes manual groups back to the flat list and exposes an explicit automatic reset', async () => {
		const changes: GroupConfig[][] = []
		let resets = 0
		const container = await renderOrganizer({
			statuses: buildStatuses(2),
			initialGroups: [
				{ groupId: 'manual:one', name: '业务', pluginIds: ['plugin-000', 'plugin-001'] },
			],
			onGroupsChange: (groups) => {
				changes.push(groups)
			},
			onResetGroups: () => {
				resets++
			},
		})
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="编辑分组"]')!.click()
		})
		expect(document.body.textContent).toContain('编辑插件分组')
		expect(
			[...document.querySelectorAll('button')].map((button) => button.getAttribute('aria-label')),
		).toContain('删除分组 业务')
		await act(async () => {
			document.querySelector<HTMLButtonElement>('[aria-label="删除分组 业务"]')!.click()
		})
		await act(async () => {
			;[...document.querySelectorAll<HTMLButtonElement>('button')]
				.find((button) => button.textContent === '保存')!
				.click()
		})
		expect(changes.at(-1)).toEqual([])
		expect(container.textContent).toContain('全部插件')
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[aria-label="编辑分组"]')!.click()
		})
		await act(async () => {
			;[...document.querySelectorAll<HTMLButtonElement>('button')]
				.find((button) => button.textContent === '恢复自动分组')!
				.click()
		})
		expect(resets).toBe(1)
	})

	it('moves an entire fork family when a selected member is moved to ungrouped', async () => {
		const statuses = buildStatuses(3)
		statuses['plugin-001']!.address = {
			definition: statuses['plugin-000']!.address.definition,
			variant: 'fork',
			forkId: 'east',
		}
		const changes: GroupConfig[][] = []
		const container = await renderOrganizer({
			statuses,
			selectedIds: ['plugin-001'],
			initialGroups: [{ groupId: 'manual:one', name: '业务', pluginIds: Object.keys(statuses) }],
			onGroupsChange: (groups) => {
				changes.push(groups)
			},
		})
		await act(async () => {
			container
				.querySelector<HTMLElement>('[aria-label="插件列表与分组"]')!
				.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', bubbles: true }))
		})
		expect(changes.at(-1)).toEqual([
			{ groupId: 'manual:one', name: '业务', pluginIds: ['plugin-002'] },
		])
	})
})
