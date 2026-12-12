import { m } from '#i18n/messages'
import { Badge, Box, Group, Popover, Text, TextInput, Tooltip } from '@mantine/core'
import { IconChevronDown, IconFolder, IconSearch } from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'

export type ConfigSectionNavItem = {
	key: string
	path: readonly string[]
	label: string
	shortLabel: string
	pathLabel?: string
	description?: string
	dirty: boolean
	errorCount: number
	overrideCount: number
	fieldCount: number
}

type TreeNode = {
	id: string
	segment: string
	section?: ConfigSectionNavItem
	children: TreeNode[]
}

function buildSectionTree(sections: readonly ConfigSectionNavItem[]): TreeNode[] {
	const roots: TreeNode[] = []
	const byPrefix = new Map<string, TreeNode>()

	const ensureBranch = (segments: readonly string[]): TreeNode => {
		const id = JSON.stringify(segments)
		const existing = byPrefix.get(id)
		if (existing) return existing
		const node: TreeNode = {
			id,
			segment: segments.at(-1) ?? '',
			children: [],
		}
		byPrefix.set(id, node)
		if (segments.length <= 1) {
			roots.push(node)
		} else {
			const parent = ensureBranch(segments.slice(0, -1))
			parent.children.push(node)
		}
		return node
	}

	for (const section of sections) {
		if (section.path.length === 0) {
			const rootNode: TreeNode = {
				id: section.key,
				segment: section.shortLabel,
				section,
				children: [],
			}
			byPrefix.set(section.key, rootNode)
			roots.unshift(rootNode)
			continue
		}
		const node = ensureBranch(section.path)
		node.section = section
		node.segment = section.shortLabel
	}

	return roots
}

function subtreeStats(node: TreeNode): { dirty: number; errors: number } {
	let dirty = node.section?.dirty ? 1 : 0
	let errors = node.section?.errorCount ?? 0
	for (const child of node.children) {
		const stats = subtreeStats(child)
		dirty += stats.dirty
		errors += stats.errors
	}
	return { dirty, errors }
}

function filterSectionTree(nodes: readonly TreeNode[], query: string): TreeNode[] {
	if (!query) return [...nodes]
	const out: TreeNode[] = []
	for (const node of nodes) {
		const children = filterSectionTree(node.children, query)
		const matchesSelf =
			node.segment.toLowerCase().includes(query) ||
			Boolean(node.section?.label.toLowerCase().includes(query)) ||
			Boolean(node.section?.pathLabel?.toLowerCase().includes(query))
		if (matchesSelf || children.length > 0) {
			out.push({ ...node, children })
		}
	}
	return out
}

export function shouldUseSectionRail(sections: readonly ConfigSectionNavItem[]): boolean {
	return sections.length >= 6 || sections.some((section) => section.path.length >= 2)
}

export function ConfigSectionStrip({
	sections,
	activeKey,
	onSelect,
	compactFallback = false,
}: {
	sections: readonly ConfigSectionNavItem[]
	activeKey: string
	onSelect: (key: string) => void
	compactFallback?: boolean
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const trackRef = useRef<HTMLDivElement | null>(null)
	const [overflow, setOverflow] = useState({ left: false, right: false })
	const [pickerOpen, setPickerOpen] = useState(false)
	const [query, setQuery] = useState('')

	const updateOverflow = useCallback(() => {
		const track = trackRef.current
		if (!track) return
		const left = track.scrollLeft > 2
		const right = track.scrollLeft + track.clientWidth < track.scrollWidth - 2
		setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
	}, [])

	useEffect(() => {
		const track = trackRef.current
		if (!track) return
		updateOverflow()
		const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateOverflow) : null
		ro?.observe(track)
		track.addEventListener('scroll', updateOverflow, { passive: true })
		return () => {
			ro?.disconnect()
			track.removeEventListener('scroll', updateOverflow)
		}
	}, [sections.length, updateOverflow])

	useEffect(() => {
		const track = trackRef.current
		if (!track) return
		const active = track.querySelector<HTMLElement>('[data-active="true"]')
		if (!active) return
		const trackRect = track.getBoundingClientRect()
		const itemRect = active.getBoundingClientRect()
		const pad = 16
		if (itemRect.left < trackRect.left + pad) {
			track.scrollLeft -= trackRect.left + pad - itemRect.left
		} else if (itemRect.right > trackRect.right - pad) {
			track.scrollLeft += itemRect.right - (trackRect.right - pad)
		}
	}, [activeKey])

	const filtered = useMemo(() => {
		const normalized = query.trim().toLowerCase()
		if (!normalized) return sections
		return sections.filter(
			(section) =>
				section.label.toLowerCase().includes(normalized) ||
				Boolean(section.pathLabel?.toLowerCase().includes(normalized)),
		)
	}, [query, sections])

	const onWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
		const track = trackRef.current
		if (!track || track.scrollWidth <= track.clientWidth) return
		if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
			track.scrollLeft += event.deltaY
			event.preventDefault()
		}
	}, [])

	return (
		<div
			className="plx-configSectionStrip"
			data-fallback={compactFallback ? 'true' : undefined}
			data-overflow-left={overflow.left ? 'true' : undefined}
			data-overflow-right={overflow.right ? 'true' : undefined}
		>
			<div
				ref={trackRef}
				className="plx-configSectionStrip__track"
				role="tablist"
				aria-label={m['config.sectionsTitle']({}, opts)}
				onWheel={onWheel}
			>
				{sections.map((section) => {
					const active = section.key === activeKey
					const tip = [
						section.label,
						section.pathLabel && section.pathLabel !== section.label
							? `(${section.pathLabel})`
							: '',
						section.description ?? '',
					]
						.filter(Boolean)
						.join(' · ')
					return (
						<button
							key={section.key}
							type="button"
							role="tab"
							aria-selected={active}
							data-active={active ? 'true' : 'false'}
							className="plx-configSectionStrip__tab"
							onClick={() => onSelect(section.key)}
							title={tip}
						>
							<span className="plx-configSectionStrip__label">{section.label}</span>
							{section.errorCount > 0 ? (
								<Badge size="xs" color="red" variant="filled" circle>
									{section.errorCount}
								</Badge>
							) : section.dirty ? (
								<span
									className="plx-configSectionNav__dot plx-configSectionNav__dot--dirty"
									aria-label={m['config.dirtyLabel']({}, opts)}
								/>
							) : section.overrideCount > 0 ? (
								<span
									className="plx-configSectionNav__dot plx-configSectionNav__dot--override"
									aria-label={m['config.overrideLabel']({}, opts)}
								/>
							) : null}
						</button>
					)
				})}
			</div>

			{sections.length > 5 ? (
				<Popover
					opened={pickerOpen}
					onChange={(opened) => {
						setPickerOpen(opened)
						if (!opened) setQuery('')
					}}
					position="bottom-end"
					width={260}
					shadow="md"
				>
					<Popover.Target>
						<button
							type="button"
							className="plx-configSectionStrip__pickerBtn"
							onClick={() => setPickerOpen((open) => !open)}
							aria-label={m['config.filterSectionsAria']({}, opts)}
							title={`${m['config.sectionsTitle']({}, opts)} (${sections.length})`}
						>
							<span>{sections.length}</span>
							<IconChevronDown size={13} aria-hidden />
						</button>
					</Popover.Target>
					<Popover.Dropdown p="xs">
						<TextInput
							size="xs"
							placeholder={m['config.filterSections']({}, opts)}
							value={query}
							onChange={(event) => setQuery(event.currentTarget.value)}
							leftSection={<IconSearch size={13} />}
							mb="xs"
							autoFocus
						/>
						<div className="plx-configSectionStrip__pickerList">
							{filtered.length > 0 ? (
								filtered.map((section) => {
									const active = section.key === activeKey
									return (
										<button
											key={section.key}
											type="button"
											className="plx-configSectionRail__item"
											data-active={active ? 'true' : 'false'}
											onClick={() => {
												onSelect(section.key)
												setPickerOpen(false)
												setQuery('')
											}}
										>
											<span className="plx-configSectionRail__labelWrap">
												<span className="plx-configSectionRail__label">{section.label}</span>
												{section.pathLabel && section.pathLabel !== section.label ? (
													<span className="plx-configSectionRail__subpath">
														{section.pathLabel}
													</span>
												) : null}
											</span>
											<SectionStatusIndicators section={section} />
										</button>
									)
								})
							) : (
								<Text size="xs" c="dimmed" px={6} py={4}>
									{m['config.noMatchingSections']({}, opts)}
								</Text>
							)}
						</div>
					</Popover.Dropdown>
				</Popover>
			) : null}
		</div>
	)
}

export function ConfigSectionRail({
	sections,
	activeKey,
	onSelect,
}: {
	sections: readonly ConfigSectionNavItem[]
	activeKey: string
	onSelect: (key: string) => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [query, setQuery] = useState('')
	const tree = useMemo(() => buildSectionTree(sections), [sections])
	const normalized = query.trim().toLowerCase()
	const visibleTree = useMemo(() => filterSectionTree(tree, normalized), [tree, normalized])

	return (
		<aside className="plx-configSectionRail" aria-label={m['config.sectionsAriaLabel']({}, opts)}>
			<div className="plx-configSectionRail__header">
				<Text size="xs" fw={600} c="dimmed">
					{m['config.sectionsTitle']({}, opts)}
				</Text>
				<Badge size="xs" variant="light" color="gray">
					{sections.length}
				</Badge>
			</div>
			{sections.length >= 8 ? (
				<TextInput
					size="xs"
					placeholder={m['config.filterSections']({}, opts)}
					aria-label={m['config.filterSectionsAria']({}, opts)}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					leftSection={<IconSearch size={13} />}
					className="plx-configSectionRail__search"
				/>
			) : null}
			<div className="plx-configSectionRail__list" role="tablist" aria-orientation="vertical">
				{visibleTree.length > 0 ? (
					visibleTree.map((node) => (
						<SectionTreeItem
							key={node.id}
							node={node}
							activeKey={activeKey}
							onSelect={onSelect}
							depth={0}
						/>
					))
				) : (
					<Text size="xs" c="dimmed" px={8} py={6}>
						{m['config.noMatchingSections']({}, opts)}
					</Text>
				)}
			</div>
		</aside>
	)
}

function SectionTreeItem({
	node,
	activeKey,
	onSelect,
	depth,
}: {
	node: TreeNode
	activeKey: string
	onSelect: (key: string) => void
	depth: number
}) {
	const section = node.section
	const stats = useMemo(() => subtreeStats(node), [node])
	const active = section?.key === activeKey
	const rawSegment = section?.path.at(-1)
	const showSubpath = Boolean(section && rawSegment && node.segment !== rawSegment)

	return (
		<Box className="plx-configSectionRail__branch">
			{section ? (
				<button
					type="button"
					role="tab"
					aria-selected={active}
					data-active={active ? 'true' : 'false'}
					className="plx-configSectionRail__item"
					style={depth > 0 ? { paddingInlineStart: 10 + depth * 12 } : undefined}
					onClick={() => onSelect(section.key)}
					title={[section.label, section.pathLabel, section.description]
						.filter(Boolean)
						.join(' · ')}
				>
					<span className="plx-configSectionRail__labelWrap">
						<span className="plx-configSectionRail__label">{node.segment}</span>
						{showSubpath ? (
							<span className="plx-configSectionRail__subpath">{rawSegment}</span>
						) : null}
					</span>
					<SectionStatusIndicators section={section} />
				</button>
			) : (
				<div
					className="plx-configSectionRail__group"
					style={depth > 0 ? { paddingInlineStart: 10 + depth * 12 } : undefined}
				>
					<IconFolder size={13} className="plx-configSectionRail__folderIcon" aria-hidden />
					<span className="plx-configSectionRail__label">{node.segment}</span>
					{stats.errors > 0 ? (
						<Badge size="xs" color="red" variant="light">
							{stats.errors}
						</Badge>
					) : stats.dirty > 0 ? (
						<span className="plx-configSectionNav__dot plx-configSectionNav__dot--dirty" />
					) : null}
				</div>
			)}
			{node.children.length > 0 ? (
				<div className="plx-configSectionRail__children">
					{node.children.map((child) => (
						<SectionTreeItem
							key={child.id}
							node={child}
							activeKey={activeKey}
							onSelect={onSelect}
							depth={depth + 1}
						/>
					))}
				</div>
			) : null}
		</Box>
	)
}

function SectionStatusIndicators({ section }: { section: ConfigSectionNavItem }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	if (section.errorCount > 0) {
		return (
			<Tooltip label={m['config.errorTooltip']({ count: section.errorCount }, opts)} withArrow>
				<Badge size="xs" color="red" variant="filled">
					{section.errorCount}
				</Badge>
			</Tooltip>
		)
	}
	if (section.dirty || section.overrideCount > 0) {
		return (
			<Group gap={4} wrap="nowrap">
				{section.dirty ? (
					<Tooltip label={m['config.dirtyTooltip']({}, opts)} withArrow>
						<Badge
							size="xs"
							color="yellow"
							variant="light"
							aria-label={m['config.dirtyLabel']({}, opts)}
						>
							{m['config.dirtyLabel']({}, opts)}
						</Badge>
					</Tooltip>
				) : null}
				{section.overrideCount > 0 ? (
					<Tooltip
						label={m['config.overrideTooltip']({ count: section.overrideCount }, opts)}
						withArrow
					>
						<span className="plx-configSectionRail__count">{section.overrideCount}</span>
					</Tooltip>
				) : null}
			</Group>
		)
	}
	return null
}
