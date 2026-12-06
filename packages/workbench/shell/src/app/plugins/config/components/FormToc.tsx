import { m } from '#i18n'
import { Badge, Box, Group, Popover, Stack, Text, TextInput } from '@mantine/core'
import { IconListSearch, IconSearch, IconX } from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAutoFormCtx } from 'valibot-form/web'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import {
	buildOutlineTree,
	filterOutlineTree,
	type OutlineNode,
} from '../../detail/workbench/outline'

export type ConfigSearchEntry = {
	sectionKey: string
	sectionLabel: string
	fieldPath: string
	fieldName: string
	label: string
	description?: string
}

type AnchorItem = {
	id: string
	label: string
	depth: number
	fieldPath?: string
}

export function FormToc({
	sectionIdPrefix,
	fieldIdPrefix,
	scrollHost,
	scrollHostVersion = 0,
	searchEntries,
	activeSectionKey,
	onSelectSearchEntry,
}: {
	sectionIdPrefix: string
	fieldIdPrefix: string
	scrollHost?: HTMLElement | null
	scrollHostVersion: number
	searchEntries?: readonly ConfigSearchEntry[]
	activeSectionKey?: string
	onSelectSearchEntry?: (entry: ConfigSearchEntry) => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const { sections } = useAutoFormCtx<any>()
	const [anchors, setAnchors] = useState<AnchorItem[]>([])
	const anchorsRef = useRef<AnchorItem[]>([])
	const elementsRef = useRef<Map<string, HTMLElement>>(new Map())
	const stripRef = useRef<HTMLDivElement | null>(null)
	const [activeId, setActiveId] = useState<string | null>(null)
	const [overflow, setOverflow] = useState({ left: false, right: false })
	const [searchOpen, setSearchOpen] = useState(false)
	const [query, setQuery] = useState('')

	useEffect(() => {
		const host = scrollHost
		if (!host) {
			anchorsRef.current = []
			elementsRef.current.clear()
			setAnchors([])
			setActiveId(null)
			return undefined
		}
		let frame = 0
		let scanFrame = 0
		let observer: MutationObserver | null = null

		const scan = () => {
			scanFrame = 0
			const nodes = Array.from(host.querySelectorAll('[data-config-anchor]')) as HTMLElement[]
			const nextElements = new Map<string, HTMLElement>()
			const parsed: AnchorItem[] = []
			for (const el of nodes) {
				const id = el.id
				if (!id) continue
				if (!id.startsWith(sectionIdPrefix) && !id.startsWith(fieldIdPrefix)) continue
				nextElements.set(id, el)
				parsed.push({
					id,
					label: el.getAttribute('data-config-anchor-label') ?? id,
					depth: Number(el.getAttribute('data-config-anchor-depth') ?? 1),
					fieldPath: el.getAttribute('data-config-anchor-field-id') ?? undefined,
				})
			}
			elementsRef.current = nextElements
			anchorsRef.current = parsed
			setAnchors(parsed)
			setActiveId((prev) => {
				if (prev && parsed.some((item) => item.id === prev)) return prev
				return parsed[0]?.id ?? null
			})
		}

		scan()
		if (typeof MutationObserver !== 'undefined') {
			observer = new MutationObserver(() => {
				if (scanFrame) cancelAnimationFrame(scanFrame)
				scanFrame = requestAnimationFrame(scan)
			})
			observer.observe(host, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: [
					'id',
					'data-config-anchor',
					'data-config-anchor-label',
					'data-config-anchor-depth',
				],
			})
		}

		const onScroll = () => {
			if (frame) cancelAnimationFrame(frame)
			frame = requestAnimationFrame(() => {
				const scrollTop = host.scrollTop
				const viewport = host.clientHeight
				const hostTop = host.getBoundingClientRect().top
				const anchorOffset = 32
				let current: { id: string; score: number } | null = null

				for (const anchor of anchorsRef.current) {
					const el = elementsRef.current.get(anchor.id)
					if (!el || !el.isConnected) continue
					const pos = el.getBoundingClientRect().top - hostTop + scrollTop
					const delta = Math.abs(pos - scrollTop - anchorOffset)
					const inView = pos >= scrollTop - 20 && pos < scrollTop + viewport - 80
					const score = inView ? delta * 0.5 : delta
					if (!current || score < current.score) {
						current = { id: anchor.id, score }
					}
				}
				if (current?.id) setActiveId(current.id)
			})
		}
		host.addEventListener('scroll', onScroll, { passive: true })
		onScroll()

		return () => {
			host.removeEventListener('scroll', onScroll)
			if (observer) observer.disconnect()
			if (scanFrame) cancelAnimationFrame(scanFrame)
			if (frame) cancelAnimationFrame(frame)
		}
	}, [scrollHost, sections.length, sectionIdPrefix, fieldIdPrefix, scrollHostVersion])

	const scrollToAnchor = useCallback(
		(id: string) => {
			if (!id || !scrollHost) return
			const target =
				elementsRef.current.get(id) ??
				Array.from(scrollHost.querySelectorAll<HTMLElement>('[data-config-anchor]')).find(
					(candidate) => candidate.id === id,
				)
			if (!target) return
			const scrollMarginTop =
				Number.parseFloat(getComputedStyle(target).scrollMarginTop || '0') || 0
			const targetBox = target.getBoundingClientRect()
			const hostBox = scrollHost.getBoundingClientRect()
			const top = targetBox.top - hostBox.top + scrollHost.scrollTop - scrollMarginTop
			scrollHost.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
			setActiveId(id)
			target.setAttribute('data-config-anchor-flash', 'true')
			window.setTimeout(() => {
				if (target.getAttribute('data-config-anchor-flash') === 'true') {
					target.removeAttribute('data-config-anchor-flash')
				}
			}, 1100)
		},
		[scrollHost],
	)

	const { stripAnchors, parentByAnchorId } = useMemo(() => {
		const depth1 = anchors.filter((item) => item.depth <= 1)
		const depth2 = anchors.filter((item) => item.depth > 1)
		const parentMap = new Map<string, string>()
		let currentParent: string | null = null
		for (const item of anchors) {
			if (item.depth <= 1) {
				currentParent = item.id
				parentMap.set(item.id, item.id)
			} else if (currentParent) {
				parentMap.set(item.id, currentParent)
			}
		}
		if (depth1.length > 1) {
			return { stripAnchors: depth1, parentByAnchorId: parentMap }
		}
		if (depth2.length > 0) {
			return { stripAnchors: depth2, parentByAnchorId: new Map<string, string>() }
		}
		return { stripAnchors: anchors, parentByAnchorId: new Map<string, string>() }
	}, [anchors])

	const activeStripId = useMemo(() => {
		if (!activeId) return null
		if (stripAnchors.some((item) => item.id === activeId)) return activeId
		return parentByAnchorId.get(activeId) ?? null
	}, [activeId, parentByAnchorId, stripAnchors])

	const updateOverflow = useCallback(() => {
		const strip = stripRef.current
		if (!strip) return
		const left = strip.scrollLeft > 2
		const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 2
		setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
	}, [])

	useEffect(() => {
		const strip = stripRef.current
		if (!strip) return
		updateOverflow()
		const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateOverflow) : null
		ro?.observe(strip)
		strip.addEventListener('scroll', updateOverflow, { passive: true })
		return () => {
			ro?.disconnect()
			strip.removeEventListener('scroll', updateOverflow)
		}
	}, [stripAnchors.length, updateOverflow])

	useEffect(() => {
		const strip = stripRef.current
		if (!strip || !activeStripId) return
		const active = strip.querySelector<HTMLElement>('[data-toc-active="true"]')
		if (!active) return
		const stripBox = strip.getBoundingClientRect()
		const itemBox = active.getBoundingClientRect()
		const pad = 16
		if (itemBox.left < stripBox.left + pad) {
			strip.scrollLeft -= stripBox.left + pad - itemBox.left
		} else if (itemBox.right > stripBox.right - pad) {
			strip.scrollLeft += itemBox.right - (stripBox.right - pad)
		}
	}, [activeStripId])

	const handleStripWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
		const strip = stripRef.current
		if (!strip || strip.scrollWidth <= strip.clientWidth) return
		if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
			strip.scrollLeft += event.deltaY
			event.preventDefault()
		}
	}, [])

	const outlineTree = useMemo(() => buildOutlineTree(anchors), [anchors])
	const normalizedQuery = query.trim().toLowerCase()
	const filteredOutline = useMemo(
		() => filterOutlineTree(outlineTree, normalizedQuery),
		[outlineTree, normalizedQuery],
	)

	const hasMultipleSections = useMemo(() => {
		if (!searchEntries || searchEntries.length === 0) return false
		const first = searchEntries[0]!.sectionKey
		return searchEntries.some((entry) => entry.sectionKey !== first)
	}, [searchEntries])

	const crossSectionMatches = useMemo(() => {
		if (!normalizedQuery || !hasMultipleSections || !searchEntries) return []
		return searchEntries.filter(
			(entry) =>
				entry.label.toLowerCase().includes(normalizedQuery) ||
				entry.fieldName.toLowerCase().includes(normalizedQuery) ||
				entry.fieldPath.toLowerCase().includes(normalizedQuery) ||
				entry.sectionLabel.toLowerCase().includes(normalizedQuery) ||
				Boolean(entry.description?.toLowerCase().includes(normalizedQuery)),
		)
	}, [hasMultipleSections, normalizedQuery, searchEntries])

	const handleSelectOutlineNode = useCallback(
		(id: string) => {
			scrollToAnchor(id)
			setSearchOpen(false)
		},
		[scrollToAnchor],
	)

	const handleSelectCrossMatch = useCallback(
		(entry: ConfigSearchEntry) => {
			if (entry.sectionKey === activeSectionKey) {
				const local = anchorsRef.current.find(
					(anchor) =>
						anchor.label === entry.label ||
						anchor.id.endsWith(`-${entry.fieldName}`) ||
						anchor.fieldPath?.endsWith(`-${entry.fieldName}`),
				)
				if (local) {
					scrollToAnchor(local.id)
					setSearchOpen(false)
					return
				}
			}
			onSelectSearchEntry?.(entry)
			setSearchOpen(false)
		},
		[activeSectionKey, onSelectSearchEntry, scrollToAnchor],
	)

	if (anchors.length === 0) return null

	const showCrossSectionResults = Boolean(normalizedQuery && hasMultipleSections && searchEntries)
	const searchPlaceholder = hasMultipleSections
		? m['config.tocSearchAllPlaceholder']({}, opts)
		: m['config.tocSearchPlaceholder']({}, opts)

	return (
		<div
			className="plx-configTocBar"
			data-overflow-left={overflow.left ? 'true' : undefined}
			data-overflow-right={overflow.right ? 'true' : undefined}
		>
			<div
				ref={stripRef}
				className="plx-configTocBar__track"
				role="navigation"
				aria-label={m['config.tocAriaLabel']({}, opts)}
				onWheel={handleStripWheel}
			>
				{stripAnchors.map((anchor) => {
					const active = anchor.id === activeStripId
					return (
						<button
							key={anchor.id}
							type="button"
							className="plx-configTocBar__pill"
							data-active={active ? 'true' : 'false'}
							data-toc-active={active ? 'true' : undefined}
							aria-current={active ? 'location' : undefined}
							onClick={() => scrollToAnchor(anchor.id)}
							title={anchor.label}
						>
							{anchor.label}
						</button>
					)
				})}
			</div>

			<Popover
				opened={searchOpen}
				onChange={(opened) => {
					setSearchOpen(opened)
					if (!opened) setQuery('')
				}}
				position="bottom-end"
				width={340}
				shadow="md"
			>
				<Popover.Target>
					<button
						type="button"
						className="plx-configTocBar__expandBtn"
						data-active={searchOpen ? 'true' : 'false'}
						onClick={() => setSearchOpen((open) => !open)}
						aria-label={m['config.tocExpandAria']({}, opts)}
						aria-expanded={searchOpen}
						title={m['config.tocExpandTitle']({}, opts)}
					>
						<IconListSearch size={14} aria-hidden />
						<span>{m['config.tocButton']({}, opts)}</span>
						<span className="plx-configTocBar__count">{anchors.length}</span>
					</button>
				</Popover.Target>
				<Popover.Dropdown p="xs" className="plx-configTocBar__popover">
					<Stack gap="xs">
						<Group justify="space-between" align="center" gap="xs">
							<Text size="xs" fw={600} c="dimmed">
								{showCrossSectionResults
									? m['config.tocCrossMatchCount']({ count: crossSectionMatches.length }, opts)
									: normalizedQuery
										? m['config.tocMatchCount'](
												{ shown: filteredOutline.matchCount, total: anchors.length },
												opts,
											)
										: m['config.tocCount']({ count: anchors.length }, opts)}
							</Text>
							{normalizedQuery ? (
								<Badge size="xs" variant="light" color="gray">
									{m['config.tocFiltering']({}, opts)}
								</Badge>
							) : null}
						</Group>
						<TextInput
							size="xs"
							placeholder={searchPlaceholder}
							aria-label={searchPlaceholder}
							value={query}
							onChange={(event) => setQuery(event.currentTarget.value)}
							onKeyDown={(event) => {
								if (event.key === 'Escape') {
									setSearchOpen(false)
									return
								}
								if (event.key === 'Enter') {
									event.preventDefault()
									if (showCrossSectionResults && crossSectionMatches[0]) {
										handleSelectCrossMatch(crossSectionMatches[0])
									} else if (filteredOutline.items[0]) {
										handleSelectOutlineNode(filteredOutline.items[0].id)
									}
								}
							}}
							leftSection={<IconSearch size={14} />}
							rightSection={
								query ? (
									<button
										type="button"
										className="plx-configTocBar__clearBtn"
										aria-label={m['config.clearSearch']({}, opts)}
										onClick={() => setQuery('')}
									>
										<IconX size={12} />
									</button>
								) : null
							}
							autoFocus
						/>
						<div
							className="plx-configTocBar__popoverList"
							role="navigation"
							aria-label={m['config.tocExpandTitle']({}, opts)}
						>
							{showCrossSectionResults ? (
								crossSectionMatches.length > 0 ? (
									<Stack gap={4}>
										{crossSectionMatches.slice(0, 60).map((entry) => (
											<button
												key={`${entry.sectionKey}:${entry.fieldPath}`}
												type="button"
												className="plx-configTocBar__searchRow"
												onClick={() => handleSelectCrossMatch(entry)}
											>
												<Group justify="space-between" gap={6} wrap="nowrap">
													<Text size="xs" fw={600} truncate>
														{entry.label}
													</Text>
													<Badge
														size="xs"
														variant={entry.sectionKey === activeSectionKey ? 'light' : 'outline'}
														color={entry.sectionKey === activeSectionKey ? 'blue' : 'gray'}
														style={{ flexShrink: 0 }}
													>
														{entry.sectionLabel}
													</Badge>
												</Group>
												<Text size="xs" c="dimmed" truncate>
													{entry.fieldPath}
												</Text>
											</button>
										))}
									</Stack>
								) : (
									<Text size="xs" c="dimmed" py={8} ta="center">
										{m['config.tocEmptyAll']({}, opts)}
									</Text>
								)
							) : filteredOutline.items.length > 0 ? (
								<Stack gap={2}>
									{filteredOutline.items.map((node) => (
										<PopoverOutlineBranch
											key={node.id}
											node={node}
											activeId={activeId}
											onSelect={handleSelectOutlineNode}
										/>
									))}
								</Stack>
							) : (
								<Text size="xs" c="dimmed" py={8} ta="center">
									{m['config.tocEmpty']({}, opts)}
								</Text>
							)}
						</div>
					</Stack>
				</Popover.Dropdown>
			</Popover>
		</div>
	)
}

function PopoverOutlineBranch({
	node,
	activeId,
	onSelect,
	depth = 0,
}: {
	node: OutlineNode
	activeId: string | null
	onSelect: (id: string) => void
	depth?: number
}) {
	const isActive = node.id === activeId
	return (
		<Box style={depth > 0 ? { paddingInlineStart: depth * 12 } : undefined}>
			<button
				type="button"
				className="plx-configTocBar__treeNode"
				data-active={isActive ? 'true' : 'false'}
				aria-current={isActive ? 'location' : undefined}
				onClick={() => onSelect(node.id)}
				title={node.label}
			>
				<span
					className="plx-pluginWorkbench__outlineDot"
					data-active={isActive ? 'true' : 'false'}
				/>
				<Text size="xs" fw={isActive ? 700 : 500} truncate style={{ flex: 1, textAlign: 'left' }}>
					{node.label}
				</Text>
				{node.children.length > 0 ? (
					<Badge size="xs" variant="light" color="gray">
						{node.children.length}
					</Badge>
				) : null}
			</button>
			{node.children.length > 0 ? (
				<Stack gap={2} mt={2} className="plx-pluginWorkbench__outlineBranch">
					{node.children.map((child) => (
						<PopoverOutlineBranch
							key={child.id}
							node={child}
							activeId={activeId}
							onSelect={onSelect}
							depth={depth + 1}
						/>
					))}
				</Stack>
			) : null}
		</Box>
	)
}
