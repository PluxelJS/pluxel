import { Box, Text, UnstyledButton } from '@mantine/core'
import { memo, type ReactNode } from 'react'
import type { RuntimeLogLine } from '../../runtime'
import { useThemeModel } from '../../theme'
import {
	formatCategory,
	formatTime,
	messageToText,
	oneLine,
	renderAnsi,
	stripAnsi,
} from './logFormatting'

export const LOG_ROW_HEIGHT = 28
export interface LogRowProps {
	line: RuntimeLogLine
	preview?: boolean
	wrap?: boolean
	selected?: boolean
	striped?: boolean
	onSelect?: (line: RuntimeLogLine) => void
	showName?: boolean
	showCategory?: boolean
	ansi?: boolean
	highlight?: RegExp | null
}

function renderHighlightedText(text: string, highlight: RegExp): ReactNode {
	const matcher = new RegExp(
		highlight.source,
		highlight.flags.includes('g') ? highlight.flags : `${highlight.flags}g`,
	)
	const parts: ReactNode[] = []
	let lastIndex = 0
	let match: RegExpExecArray | null
	let count = 0
	while ((match = matcher.exec(text)) !== null) {
		const value = match[0]
		if (!value) {
			matcher.lastIndex++
			continue
		}
		if (match.index > lastIndex) {
			parts.push(text.slice(lastIndex, match.index))
		}
		parts.push(
			<mark key={`${match.index}:${count++}`} className="plx-logRow__highlight">
				{value}
			</mark>,
		)
		lastIndex = match.index + value.length
		if (count >= 64) break
	}
	if (lastIndex < text.length) parts.push(text.slice(lastIndex))
	return parts.length > 0 ? parts : text
}

/** A shared, read-only record presentation; the containing surface owns selection. */
export const LogRow = memo(function LogRow({
	line,
	preview = false,
	wrap = false,
	selected = false,
	striped = false,
	onSelect,
	showName = false,
	showCategory = false,
	ansi = true,
	highlight = null,
}: LogRowProps) {
	const palette = useThemeModel().log
	const levelColor = palette.levels[line.level] ?? palette.levels.default
	const text = messageToText(line)
	const message = preview || wrap ? text : oneLine(text)
	const renderedMessage = highlight
		? renderHighlightedText(stripAnsi(message), highlight)
		: ansi
			? renderAnsi(message, palette.ansi16)
			: stripAnsi(message)

	const content = (
		<>
			<Box
				style={{
					display: 'flex',
					alignItems: 'center',
					gap: 'var(--mantine-spacing-xs)',
					flexShrink: 0,
					minWidth: 0,
					...(wrap && !preview ? { paddingTop: 2 } : {}),
				}}
			>
				<Text
					component="time"
					size="xs"
					c="dimmed"
					style={{ fontFamily: 'inherit', whiteSpace: 'nowrap' }}
				>
					{formatTime(line.ts)}
				</Text>
				<Text
					component="span"
					size="xs"
					fw={600}
					c={levelColor}
					style={{ width: '7ch', flexShrink: 0 }}
				>
					{line.level.toUpperCase()}
				</Text>
				{showName && line.name && (
					<Text
						component="span"
						size="xs"
						truncate
						title={line.name}
						style={{ maxWidth: 'clamp(140px, 22vw, 280px)' }}
					>
						{line.name}
					</Text>
				)}
				{showCategory && line.category?.length ? (
					<Text
						component="span"
						size="xs"
						c="dimmed"
						truncate
						title={formatCategory(line.category)}
						style={{ maxWidth: 'clamp(140px, 20vw, 260px)' }}
					>
						{formatCategory(line.category)}
					</Text>
				) : null}
			</Box>
			<Text
				component="span"
				size="xs"
				lineClamp={preview ? 2 : undefined}
				style={{
					fontFamily: 'inherit',
					minWidth: 0,
					overflow: 'hidden',
					...(preview || wrap
						? { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', flex: preview ? undefined : 1 }
						: { whiteSpace: 'nowrap', textOverflow: 'ellipsis', flex: 1 }),
				}}
			>
				{renderedMessage}
			</Text>
		</>
	)
	const style = {
		display: 'flex',
		flexDirection: preview ? ('column' as const) : ('row' as const),
		alignItems: preview ? 'stretch' : wrap ? 'flex-start' : 'center',
		gap: preview ? 0 : 'var(--mantine-spacing-xs)',
		width: '100%',
		minWidth: 0,
		fontFamily: 'var(--mantine-font-family-monospace)',
		borderBottom: '1px solid var(--mantine-color-default-border)',
		background: selected ? palette.rowSelectedBg : striped ? palette.listStripe : undefined,
		boxShadow: selected ? 'inset 2px 0 0 var(--mantine-primary-color-filled)' : undefined,
		...(preview
			? { paddingBlock: 'var(--mantine-spacing-xs)' }
			: wrap
				? {
						minHeight: LOG_ROW_HEIGHT,
						paddingBlock: 4,
						paddingInline: 'var(--mantine-spacing-xs)',
					}
				: { height: LOG_ROW_HEIGHT, paddingInline: 'var(--mantine-spacing-xs)' }),
	}
	if (preview || !onSelect) return <Box style={style}>{content}</Box>
	return (
		<UnstyledButton
			aria-pressed={selected}
			style={{ ...style, userSelect: 'text' }}
			onClick={(event) => {
				const selection = window.getSelection()
				if (
					selection &&
					!selection.isCollapsed &&
					selection.anchorNode &&
					event.currentTarget.contains(selection.anchorNode)
				)
					return
				onSelect(line)
			}}
		>
			{content}
		</UnstyledButton>
	)
})
