// @vitest-environment jsdom

import { MantineProvider } from '@mantine/core'
import type { WorkbenchContentPlan } from '@pluxel/workbench/client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { AppLocaleProvider } from '../../src/app/frames/AppLocaleProvider'
import { prepareReactDom } from '../fixtures/react-dom'
import { WorkbenchContentRenderer } from '../../src/app/workbench/WorkbenchContentRenderer'

const mounted = new Set<Root>()

beforeAll(prepareReactDom)

afterEach(async () => {
	await act(async () => {
		for (const root of mounted) root.unmount()
	})
	mounted.clear()
	document.body.replaceChildren()
	window.localStorage.removeItem('pluxel-workbench-locale')
	vi.restoreAllMocks()
})

const heading = 'Redis <script>Markup stays text</script>'
const plan = {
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
			<WorkbenchContentRenderer plan={plan} />
			<WorkbenchContentRenderer plan={plan} />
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
