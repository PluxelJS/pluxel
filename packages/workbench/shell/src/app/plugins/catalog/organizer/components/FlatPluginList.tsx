import { Box, Stack, Text } from '@mantine/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useRef, type ReactNode } from 'react'
import { FILTERED_FLAT_VIRTUALIZE_THRESHOLD, FLAT_VIRTUAL_OVERSCAN } from '../constants'
import { iid } from '../controllerModel'

type FlatPluginListProps = {
	ids: string[]
	focusedId: string | null
	renderRow: (id: string) => ReactNode
	rowHeight: number
	emptyLabel: string
	listLabel: string
}

export function FlatPluginList({
	ids,
	focusedId,
	renderRow,
	rowHeight,
	emptyLabel,
	listLabel,
}: FlatPluginListProps) {
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const virtualize = ids.length > FILTERED_FLAT_VIRTUALIZE_THRESHOLD
	const focusedIndex = focusedId ? ids.indexOf(focusedId) : -1
	const virtualizer = useVirtualizer({
		count: ids.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => rowHeight,
		overscan: FLAT_VIRTUAL_OVERSCAN,
		enabled: virtualize,
		initialRect: { width: 0, height: Math.max(rowHeight * 8, 1) },
	})
	useEffect(() => {
		if (!virtualize || focusedIndex < 0) return
		virtualizer.scrollToIndex(focusedIndex, { align: 'auto' })
	}, [focusedIndex, virtualize, virtualizer])

	if (ids.length === 0) {
		return (
			<Box
				style={{
					flex: 1,
					minHeight: 0,
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					padding: 12,
				}}
			>
				<Text size="sm" c="dimmed">
					{emptyLabel}
				</Text>
			</Box>
		)
	}

	const virtualItems = virtualizer.getVirtualItems()
	const fallbackStart = Math.max(0, focusedIndex - FLAT_VIRTUAL_OVERSCAN)
	// Provide bounded rows until the scroll viewport has been measured.
	const positions =
		!virtualize || virtualItems.length > 0
			? virtualItems
			: Array.from(
					{ length: Math.min(ids.length - fallbackStart, FLAT_VIRTUAL_OVERSCAN * 2 + 8) },
					(_, offset) => {
						const index = fallbackStart + offset
						return { index, start: index * rowHeight }
					},
				)
	return (
		<Box
			ref={scrollRef}
			data-virtual-scroll={virtualize || undefined}
			style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', paddingRight: 4 }}
		>
			<SortableContext items={ids.map(iid)} strategy={verticalListSortingStrategy}>
				{virtualize ? (
					<Box
						role="list"
						aria-label={listLabel}
						style={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}
					>
						{positions.map(({ index, start }) => {
							const id = ids[index]
							if (!id) return null
							return (
								<Box
									key={id}
									style={{
										position: 'absolute',
										top: 0,
										left: 0,
										width: '100%',
										transform: `translateY(${start}px)`,
									}}
								>
									{renderRow(id)}
								</Box>
							)
						})}
					</Box>
				) : (
					<Stack gap={0} align="stretch" role="list" aria-label={listLabel}>
						{ids.map(renderRow)}
					</Stack>
				)}
			</SortableContext>
		</Box>
	)
}
