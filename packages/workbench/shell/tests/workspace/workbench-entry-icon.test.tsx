// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatPluginNodeReference, type PluginNodeAddress } from '@pluxel/core'
import type { WorkbenchIconGlyphMap, WorkbenchLayout } from '@pluxel/workbench/client'
import { compileWorkbenchSnapshot } from '../../src/workbench/client-snapshot'
import { groupPublicationEntries, type PageEntry } from '../../src/app/workbench/applicationCatalog'
import { resolveDocumentTabPresentation } from '../../src/app/workbench/tabPresentation'
import {
	WorkbenchEntryIcon,
	WorkbenchIconsProvider,
} from '../../src/app/workbench/WorkbenchEntryIcon'

const roots = new Set<Root>()

beforeEach(() => {
	;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
	await act(async () => {
		for (const root of roots) root.unmount()
		roots.clear()
	})
	document.body.replaceChildren()
})

function render(node: React.ReactNode): HTMLDivElement {
	const container = document.createElement('div')
	document.body.appendChild(container)
	const root = createRoot(container)
	roots.add(root)
	act(() => {
		root.render(node)
	})
	return container
}

const sampleIcons: WorkbenchIconGlyphMap = Object.freeze({
	radar: Object.freeze({
		paths: Object.freeze([
			Object.freeze({ d: 'M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0' }),
			Object.freeze({
				d: 'M12 12l4 -4',
				fill: 'currentColor' as const,
				stroke: 'none' as const,
				opacity: 0.5,
			}),
		]),
	}),
	cpu: Object.freeze({
		paths: Object.freeze([Object.freeze({ d: 'M4 4h16v16h-16z' })]),
	}),
})

describe('WorkbenchEntryIcon', () => {
	it('renders native svg paths from layout icons context with Tabler 1.7px stroke defaults', () => {
		const container = render(
			<WorkbenchIconsProvider icons={sampleIcons}>
				<WorkbenchEntryIcon icon="radar" size={16} />
			</WorkbenchIconsProvider>,
		)
		const svg = container.querySelector('svg')
		expect(svg).not.toBeNull()
		expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')
		expect(svg?.getAttribute('width')).toBe('16')
		expect(svg?.getAttribute('height')).toBe('16')
		expect(svg?.getAttribute('fill')).toBe('none')
		expect(svg?.getAttribute('stroke')).toBe('currentColor')
		expect(svg?.getAttribute('stroke-width')).toBe('1.7')
		expect(svg?.getAttribute('stroke-linecap')).toBe('round')
		expect(svg?.getAttribute('stroke-linejoin')).toBe('round')
		expect(svg?.getAttribute('aria-hidden')).toBe('true')

		const paths = [...container.querySelectorAll('svg path')]
		expect(paths).toHaveLength(2)
		expect(paths[0]?.getAttribute('d')).toBe('M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0')
		expect(paths[0]?.getAttribute('fill')).toBeNull()
		expect(paths[1]?.getAttribute('d')).toBe('M12 12l4 -4')
		expect(paths[1]?.getAttribute('fill')).toBe('currentColor')
		expect(paths[1]?.getAttribute('stroke')).toBe('none')
		expect(paths[1]?.getAttribute('opacity')).toBe('0.5')
	})

	it('prefers explicit icons prop over ambient context and locks viewBox to 24x24', () => {
		const container = render(
			<WorkbenchIconsProvider icons={{ radar: sampleIcons.radar! }}>
				<WorkbenchEntryIcon icon="cpu" icons={{ cpu: sampleIcons.cpu! }} size={14} />
			</WorkbenchIconsProvider>,
		)
		const svg = container.querySelector('svg')
		expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24')
		expect(svg?.getAttribute('width')).toBe('14')
		expect(container.querySelector('svg path')?.getAttribute('d')).toBe('M4 4h16v16h-16z')
	})

	it('falls back to IconApps when icon is omitted or missing from the glyph map', () => {
		const noIcon = render(<WorkbenchEntryIcon size={20} />)
		const missingGlyph = render(
			<WorkbenchIconsProvider icons={sampleIcons}>
				<WorkbenchEntryIcon icon="database" size={20} />
			</WorkbenchIconsProvider>,
		)
		const noIconSvg = noIcon.querySelector('svg')
		const missingSvg = missingGlyph.querySelector('svg')
		expect(noIconSvg).not.toBeNull()
		expect(missingSvg).not.toBeNull()
		expect(missingSvg?.outerHTML).toBe(noIconSvg?.outerHTML)
		expect(noIconSvg?.classList.contains('tabler-icon-apps')).toBe(true)
	})

	it('resolves published route, tab, panel, and group icons in tabPresentation and applicationCatalog', () => {
		const owner: PluginNodeAddress = {
			definition: {
				entry: { kind: 'package-root', packageName: '@test/radar' },
				exportName: 'RadarPlugin',
			},
			variant: 'default',
		}
		const layout: WorkbenchLayout = {
			profile: 1,
			revision: 1,
			target: null,
			icons: sampleIcons,
			entries: [
				{
					descriptor: { kind: 'view', owner: owner.definition, key: 'radarRoute' },
					target: { node: owner, displayName: 'Radar' },
					renderer: owner,
					definitionRevisions: { target: 1, renderer: 1 },
					placement: {
						kind: 'route',
						path: '/radar',
						title: 'Radar',
						icon: 'radar',
						navigation: {
							label: 'Radar',
							group: { id: 'ops', label: 'Ops', icon: 'cpu' },
						},
						frame: 'shell',
						order: 1,
					},
					federatedViewRef: {
						profile: 1,
						producer: 'test_radar',
						buildRevision: 'rev1',
						manifestUrl: '/__pluxel/runtime/federation/test_radar/rev1/mf-manifest.json',
						expose: './views/radarRoute',
						descriptor: { kind: 'view', owner: owner.definition, key: 'radarRoute' },
					},
				},
			],
		}
		const globalSnapshot = compileWorkbenchSnapshot(null, layout)
		const grouped = [...groupPublicationEntries(layout.entries as readonly PageEntry[]).values()]
		expect(grouped[0]?.icon).toBe('cpu')

		const routeTab = resolveDocumentTabPresentation('t-route', '/radar', 'Radar', '/', 'en', {
			globalSnapshot,
		})
		const renderedRouteIcon = render(routeTab.icon)
		expect(renderedRouteIcon.querySelector('svg path')?.getAttribute('d')).toBe(
			'M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
		)

		const panelLayout: WorkbenchLayout = {
			profile: 1,
			revision: 1,
			target: { node: owner, displayName: 'Radar' },
			icons: { cpu: sampleIcons.cpu! },
			entries: [
				{
					descriptor: { kind: 'view', owner: owner.definition, key: 'sidePanel' },
					target: { node: owner, displayName: 'Radar' },
					renderer: owner,
					definitionRevisions: { target: 1, renderer: 1 },
					placement: {
						kind: 'panel',
						region: 'right',
						label: 'Inspector',
						icon: 'cpu',
						order: 1,
					},
					federatedViewRef: {
						profile: 1,
						producer: 'test_radar',
						buildRevision: 'rev1',
						manifestUrl: '/__pluxel/runtime/federation/test_radar/rev1/mf-manifest.json',
						expose: './views/sidePanel',
						descriptor: { kind: 'view', owner: owner.definition, key: 'sidePanel' },
					},
				},
			],
		}
		const ownerSnapshot = compileWorkbenchSnapshot(owner, panelLayout)
		const panelTab = resolveDocumentTabPresentation(
			'plugin-panel:test',
			undefined,
			'Inspector',
			'/',
			'en',
			{
				ownerSnapshot,
				panel: { owner: formatPluginNodeReference(owner), key: 'sidePanel', region: 'right' },
			},
		)
		const renderedPanelIcon = render(panelTab.icon)
		expect(renderedPanelIcon.querySelector('svg path')?.getAttribute('d')).toBe('M4 4h16v16h-16z')
	})
})
