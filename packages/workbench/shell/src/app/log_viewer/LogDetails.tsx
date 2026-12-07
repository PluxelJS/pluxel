import { m, type Locale } from '#i18n'
import {
	ActionIcon,
	Badge,
	Button,
	CloseButton,
	Code,
	CopyButton,
	Group,
	Stack,
	Text,
	Tooltip,
} from '@mantine/core'
import { IconCheck, IconCopy } from '@tabler/icons-react'
import type { RuntimeLogLine } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import type { LogsSearch } from '../router/logsSearch'
import { formatLineForCopy, messageToText, serializeLogValue, stripAnsi } from './logFormatting'

export interface LogDetailsProps {
	line: RuntimeLogLine
	onClose(): void
	showName?: boolean
	showCategory?: boolean
	compact?: boolean
	onFilter?: (patch: Partial<Pick<LogsSearch, 'displayName' | 'category' | 'context'>>) => void
}

type StructuredErrorLike = {
	name?: string
	message?: string
	stack?: string
	cause?: unknown
	rest: Record<string, unknown>
}

function parseStructuredError(value: unknown): StructuredErrorLike | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	const record = value as Record<string, unknown>
	const name = typeof record.name === 'string' && record.name.trim() ? record.name : undefined
	const message = typeof record.message === 'string' ? record.message : undefined
	const stack = typeof record.stack === 'string' && record.stack.trim() ? record.stack : undefined
	const cause = 'cause' in record ? record.cause : undefined
	if (!name && message === undefined && !stack && cause === undefined) return null
	const rest: Record<string, unknown> = {}
	for (const [key, entry] of Object.entries(record)) {
		if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue
		if (entry !== undefined) rest[key] = entry
	}
	return { name, message, stack, cause, rest }
}

function formatErrorForCopy(err: StructuredErrorLike): string {
	const header = [err.name, err.message].filter(Boolean).join(': ')
	const parts: string[] = []
	if (err.stack) parts.push(err.stack)
	else if (header) parts.push(header)
	if (Object.keys(err.rest).length > 0) parts.push(serializeLogValue(err.rest))
	if (err.cause !== undefined) parts.push(`Caused by:\n${serializeLogValue(err.cause)}`)
	return parts.join('\n\n')
}

function StructuredErrorBlock({
	value,
	locale,
	depth = 0,
}: {
	value: unknown
	locale: Locale
	depth?: number
}) {
	const parsed = parseStructuredError(value)
	if (!parsed) {
		return (
			<Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
				{typeof value === 'string' ? stripAnsi(value) : serializeLogValue(value)}
			</Code>
		)
	}
	const headline = [parsed.name, parsed.message].filter(Boolean).join(': ')
	const hasRest = Object.keys(parsed.rest).length > 0
	return (
		<Stack gap={6} style={{ minWidth: 0 }}>
			{headline && (
				<Text
					size="xs"
					fw={600}
					c="red"
					ff="monospace"
					style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
				>
					{stripAnsi(headline)}
				</Text>
			)}
			{parsed.stack && (
				<Code
					block
					style={{
						whiteSpace: 'pre-wrap',
						overflowWrap: 'anywhere',
						fontSize: 11.5,
						lineHeight: 1.45,
						maxHeight: 280,
						overflow: 'auto',
					}}
				>
					{stripAnsi(parsed.stack)}
				</Code>
			)}
			{hasRest && (
				<Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 11.5 }}>
					{serializeLogValue(parsed.rest)}
				</Code>
			)}
			{parsed.cause !== undefined && depth < 3 && (
				<details className="plx-pluginWorkbench__diagnostics">
					<summary>{m['logs.errorCause']({}, { locale })}</summary>
					<Stack gap={6} mt={6}>
						<StructuredErrorBlock value={parsed.cause} locale={locale} depth={depth + 1} />
					</Stack>
				</details>
			)}
		</Stack>
	)
}

/** The caller chooses drawer, panel or inline placement; details own no docking geometry. */
export function LogDetails({
	line,
	onClose,
	showName = true,
	showCategory = true,
	compact = false,
	onFilter,
}: LogDetailsProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const categoryText = line.category?.length ? line.category.join('.') : undefined
	const structuredError =
		line.error !== undefined && line.error !== null ? parseStructuredError(line.error) : null
	const displayProps = (() => {
		if (line.props === undefined || line.props === null) return null
		if (
			line.error !== undefined &&
			line.error !== null &&
			typeof line.props === 'object' &&
			!Array.isArray(line.props)
		) {
			const filtered = Object.fromEntries(
				Object.entries(line.props as Record<string, unknown>).filter(
					([key]) => key !== 'error' && key !== 'err',
				),
			)
			return Object.keys(filtered).length > 0 ? filtered : null
		}
		return line.props
	})()

	return (
		<Stack gap={compact ? 6 : 'sm'} style={{ minWidth: 0 }}>
			{compact ? (
				<Group justify="space-between" align="center" gap={6} wrap="nowrap">
					<Text size="xs" c="dimmed" truncate style={{ minWidth: 0, flex: 1 }}>
						<Text span fw={650} c="var(--mantine-color-text)">
							{line.level.toUpperCase()}
						</Text>{' '}
						· {new Date(line.ts).toLocaleTimeString(locale)} · #{line.seq}
					</Text>
					<Group gap={2} wrap="nowrap" style={{ flexShrink: 0 }}>
						<CopyButton value={formatLineForCopy(line, { showName, showCategory })}>
							{({ copied, copy }) => (
								<Tooltip
									label={copied ? m['logs.copiedText']({}, opts) : m['logs.copyText']({}, opts)}
								>
									<ActionIcon
										size="xs"
										variant="subtle"
										color="gray"
										aria-label={m['logs.copyText']({}, opts)}
										onClick={copy}
									>
										{copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
									</ActionIcon>
								</Tooltip>
							)}
						</CopyButton>
						<CopyButton value={serializeLogValue(line)}>
							{({ copied, copy }) => (
								<Button size="compact-xs" variant="subtle" px={6} onClick={copy}>
									{copied ? m['logs.copiedJson']({}, opts) : 'JSON'}
								</Button>
							)}
						</CopyButton>
						<CloseButton
							size="xs"
							aria-label={m['logs.detailsCloseAria']({}, opts)}
							onClick={onClose}
						/>
					</Group>
				</Group>
			) : (
				<>
					<Group justify="space-between" gap="xs">
						<Text fw={600} size="sm">
							{m['logs.detailsTitle']({}, opts)}
						</Text>
						<CloseButton aria-label={m['logs.detailsCloseAria']({}, opts)} onClick={onClose} />
					</Group>
					<Text size="xs" c="dimmed">
						{new Date(line.ts).toLocaleString(locale)} · {line.level.toUpperCase()} · #{line.seq}
					</Text>
				</>
			)}

			{(line.name || categoryText || line.context) && (
				<Group gap={6} wrap="wrap">
					{line.name &&
						(onFilter ? (
							<Tooltip label={m['logs.clickToFilterName']({}, opts)}>
								<Badge
									size="xs"
									variant="light"
									style={{ cursor: 'pointer' }}
									onClick={() => onFilter({ displayName: line.name })}
								>
									{line.name}
								</Badge>
							</Tooltip>
						) : (
							<Badge size="xs" variant="light">
								{line.name}
							</Badge>
						))}
					{categoryText &&
						(onFilter ? (
							<Tooltip label={m['logs.clickToFilterCategory']({}, opts)}>
								<Badge
									size="xs"
									variant="light"
									color="gray"
									style={{ cursor: 'pointer' }}
									onClick={() => onFilter({ category: categoryText })}
								>
									{categoryText}
								</Badge>
							</Tooltip>
						) : (
							<Badge size="xs" variant="light" color="gray">
								{categoryText}
							</Badge>
						))}
					{line.context &&
						(onFilter ? (
							<Tooltip label={m['logs.clickToFilterContext']({}, opts)}>
								<Badge
									size="xs"
									variant="outline"
									color="gray"
									style={{ cursor: 'pointer' }}
									onClick={() => onFilter({ context: line.context })}
								>
									{line.context}
								</Badge>
							</Tooltip>
						) : (
							<Badge size="xs" variant="outline" color="gray">
								{line.context}
							</Badge>
						))}
				</Group>
			)}
			{!compact && (
				<Group gap="xs">
					<CopyButton value={formatLineForCopy(line, { showName, showCategory })}>
						{({ copied, copy }) => (
							<Button size="compact-xs" variant="default" onClick={copy}>
								{copied ? m['logs.copiedText']({}, opts) : m['logs.copyText']({}, opts)}
							</Button>
						)}
					</CopyButton>
					<CopyButton value={serializeLogValue(line)}>
						{({ copied, copy }) => (
							<Button size="compact-xs" variant="default" onClick={copy}>
								{copied ? m['logs.copiedJson']({}, opts) : m['logs.copyJson']({}, opts)}
							</Button>
						)}
					</CopyButton>
				</Group>
			)}
			<Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
				{stripAnsi(messageToText(line))}
			</Code>
			{line.error !== undefined && line.error !== null && (
				<Stack gap={6}>
					<Group justify="space-between" gap="xs">
						<Text fw={600} size="xs">
							{m['logs.sectionError']({}, opts)}
						</Text>
						{structuredError && (
							<CopyButton value={formatErrorForCopy(structuredError)}>
								{({ copied, copy }) => (
									<Button size="compact-xs" variant="subtle" onClick={copy}>
										{copied
											? m['common.copied']({}, { locale })
											: m['logs.copyStack']({}, { locale })}
									</Button>
								)}
							</CopyButton>
						)}
					</Group>
					<StructuredErrorBlock value={line.error} locale={locale} />
				</Stack>
			)}
			{(
				[
					[m['logs.sectionProps']({}, opts), displayProps],
					[m['logs.sectionRaw']({}, opts), line.raw],
				] as const
			).map(([label, value]) =>
				value === undefined || value === null ? null : (
					<Stack key={label} gap="xs">
						<Text fw={600} size="xs">
							{label}
						</Text>
						<Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
							{serializeLogValue(value)}
						</Code>
					</Stack>
				),
			)}
		</Stack>
	)
}
