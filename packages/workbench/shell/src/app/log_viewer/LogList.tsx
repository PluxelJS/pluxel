import { m } from '#i18n/messages'
import { Button, Text } from '@mantine/core'
import { IconArrowBarToDown } from '@tabler/icons-react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { RuntimeLogLine } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogRow, LOG_ROW_HEIGHT } from './LogRow'
import type { LogStreamStore } from './logStreamStore'

export interface LogListProps {
	store: LogStreamStore
	selected?: RuntimeLogLine
	onSelect(line: RuntimeLogLine): void
	follow: boolean
	onFollowChange(follow: boolean): void
	showName?: boolean
	showCategory?: boolean
	ansi?: boolean
	wrap?: boolean
	highlight?: RegExp | null
	emptyMessage?: string
}

const MAX_UNREAD_SCAN = 100

/** Reads only the visible range; stream ownership and buffered records belong to the caller. */
export function LogList({
	store,
	selected,
	onSelect,
	follow,
	onFollowChange,
	showName,
	showCategory,
	ansi,
	wrap = false,
	highlight = null,
	emptyMessage,
}: LogListProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const version = useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
	const scrollRef = useRef<HTMLDivElement>(null)
	const autoScrollingRef = useRef(false)
	const autoScrollFrameRef = useRef<number | undefined>(undefined)
	const prevFollowRef = useRef(follow)
	const pausedAnchorRef = useRef<{ epoch: number; seq: bigint } | null>(null)

	const virtualizer = useVirtualizer({
		count: store.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => LOG_ROW_HEIGHT,
		overscan: 12,
	})

	useEffect(() => {
		if (wrap) virtualizer.measure()
	}, [wrap, virtualizer])

	useEffect(
		() => () => {
			if (autoScrollFrameRef.current !== undefined) {
				cancelAnimationFrame(autoScrollFrameRef.current)
			}
		},
		[],
	)

	// Record the tail sequence at the moment following pauses so we can show exact "+N" new arrivals.
	if (prevFollowRef.current !== follow) {
		prevFollowRef.current = follow
		if (!follow) {
			const tail = store.length > 0 ? store.get(store.length - 1) : undefined
			pausedAnchorRef.current = tail ? { epoch: tail.epoch, seq: BigInt(tail.seq) } : null
		} else {
			pausedAnchorRef.current = null
		}
	}
	if (store.length === 0) {
		pausedAnchorRef.current = null
	}

	const unreadCount = useMemo(() => {
		if (follow || store.length === 0) return 0
		const anchor = pausedAnchorRef.current
		if (!anchor) return Math.min(store.length, MAX_UNREAD_SCAN)
		let count = 0
		for (let i = store.length - 1; i >= 0 && count < MAX_UNREAD_SCAN; i--) {
			const line = store.get(i)
			if (!line) continue
			if (line.epoch === anchor.epoch && BigInt(line.seq) <= anchor.seq) break
			count++
		}
		return count
		// eslint-disable-next-line react-hooks/exhaustive-deps -- version tracks in-place ring buffer mutations
	}, [follow, store, store.length, version])

	const scrollToBottom = () => {
		if (store.length === 0) return
		autoScrollingRef.current = true
		virtualizer.scrollToIndex(store.length - 1, { align: 'end' })
		if (autoScrollFrameRef.current !== undefined) {
			cancelAnimationFrame(autoScrollFrameRef.current)
		}
		autoScrollFrameRef.current = requestAnimationFrame(() => {
			autoScrollFrameRef.current = undefined
			autoScrollingRef.current = false
		})
	}

	useEffect(() => {
		if (follow && store.length > 0) {
			scrollToBottom()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- scrollToBottom tracks latest virtualizer & store tail
	}, [follow, version, store, store.length, virtualizer])

	const resumeLabel =
		unreadCount > 0
			? m['logs.resumeFollowCount'](
					{ count: unreadCount >= MAX_UNREAD_SCAN ? '99+' : String(unreadCount) },
					opts,
				)
			: m['logs.resumeFollow']({}, opts)

	return (
		<div
			style={{
				position: 'relative',
				flex: 1,
				minHeight: 0,
				minWidth: 0,
				display: 'flex',
				flexDirection: 'column',
			}}
		>
			<div
				ref={scrollRef}
				aria-label={m['logs.listAriaLabel']({}, opts)}
				onScroll={(event) => {
					if (autoScrollingRef.current) return
					const element = event.currentTarget
					const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight
					if (follow && distanceFromBottom > LOG_ROW_HEIGHT * 2) {
						onFollowChange(false)
					} else if (!follow && distanceFromBottom <= LOG_ROW_HEIGHT * 0.5) {
						onFollowChange(true)
					}
				}}
				style={{ flex: 1, minHeight: 0, minWidth: 0, overflow: 'auto' }}
			>
				{store.length === 0 && (
					<Text size="sm" c="dimmed" p="sm">
						{emptyMessage ?? m['logs.empty']({}, opts)}
					</Text>
				)}
				<div style={{ position: 'relative', height: virtualizer.getTotalSize(), width: '100%' }}>
					{virtualizer.getVirtualItems().map((item) => {
						const line = store.get(item.index)
						if (!line) return null
						return (
							<div
								key={`${line.streamId}:${line.epoch}:${line.seq}`}
								data-index={item.index}
								ref={wrap ? virtualizer.measureElement : undefined}
								style={{
									position: 'absolute',
									top: 0,
									left: 0,
									width: '100%',
									...(wrap ? {} : { height: item.size }),
									transform: `translateY(${item.start}px)`,
								}}
							>
								<LogRow
									line={line}
									wrap={wrap}
									striped={item.index % 2 === 1}
									selected={
										selected?.streamId === line.streamId &&
										selected?.epoch === line.epoch &&
										selected?.seq === line.seq
									}
									onSelect={onSelect}
									showName={showName}
									showCategory={showCategory}
									ansi={ansi}
									highlight={highlight}
								/>
							</div>
						)
					})}
				</div>
			</div>
			{!follow && store.length > 0 && (
				<Button
					size="compact-sm"
					radius="xl"
					variant="filled"
					leftSection={<IconArrowBarToDown size={14} aria-hidden />}
					aria-label={resumeLabel}
					data-plx-follow-tag="true"
					onClick={() => {
						onFollowChange(true)
						scrollToBottom()
					}}
					style={{
						position: 'absolute',
						right: 16,
						bottom: 12,
						zIndex: 5,
						boxShadow: 'var(--mantine-shadow-md)',
					}}
				>
					{resumeLabel}
				</Button>
			)}
		</div>
	)
}
