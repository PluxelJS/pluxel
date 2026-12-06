import { m } from '#i18n'
import {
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
import type { RuntimeLogLine } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import type { LogsSearch } from '../router/logsSearch'
import { formatLineForCopy, messageToText, serializeLogValue, stripAnsi } from './logFormatting'

export interface LogDetailsProps {
	line: RuntimeLogLine
	onClose(): void
	showName?: boolean
	showCategory?: boolean
	onFilter?: (patch: Partial<Pick<LogsSearch, 'displayName' | 'category' | 'context'>>) => void
}

/** The caller chooses drawer, panel or inline placement; details own no docking geometry. */
export function LogDetails({
	line,
	onClose,
	showName = true,
	showCategory = true,
	onFilter,
}: LogDetailsProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const categoryText = line.category?.length ? line.category.join('.') : undefined

	return (
		<Stack gap="sm" style={{ minWidth: 0 }}>
			<Group justify="space-between" gap="xs">
				<Text fw={600} size="sm">
					{m['logs.detailsTitle']({}, opts)}
				</Text>
				<CloseButton aria-label={m['logs.detailsCloseAria']({}, opts)} onClick={onClose} />
			</Group>
			<Text size="xs" c="dimmed">
				{new Date(line.ts).toLocaleString(locale)} · {line.level.toUpperCase()} · #{line.seq}
			</Text>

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
			<Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
				{stripAnsi(messageToText(line))}
			</Code>
			{(
				[
					[m['logs.sectionError']({}, opts), line.error],
					[m['logs.sectionProps']({}, opts), line.props],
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
