import { ActionIcon, Button, Collapse, CopyButton, Group, Text } from '@mantine/core'
import {
	IconAlertTriangle,
	IconCheck,
	IconChevronDown,
	IconChevronUp,
	IconCopy,
	IconPuzzle,
	IconTerminal2,
	IconX,
} from '@tabler/icons-react'
import { useState } from 'react'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { useRuntimeUpdates } from '../../runtimeUpdates'
import { useOptionalWorkspaceNavigation } from '../context'
import { formatRuntimeUpdateError } from './WorkbenchUpdateStatus'

/** Global high-visibility banner surfaced on any route when HMR fails, rolls back, or retains previous revision. */
export function RuntimeUpdateBanner() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const { snapshot, error } = useRuntimeUpdates()
	const navigation = useOptionalWorkspaceNavigation()
	const [dismissedKey, setDismissedKey] = useState<string | null>(null)
	const [expanded, setExpanded] = useState(false)

	const problemSnapshot =
		snapshot?.state === 'settled' && snapshot.outcome !== 'applied' ? snapshot : null
	if (!problemSnapshot && !error) return null

	const incidentKey = problemSnapshot
		? `seq:${problemSnapshot.sequence}:${problemSnapshot.outcome}`
		: `err:${error}`
	if (dismissedKey === incidentKey) return null

	const isSevere = problemSnapshot?.outcome === 'failed' || Boolean(error)
	const title = error
		? isEn
			? 'HMR connection lost'
			: 'HMR 更新通道不可用'
		: problemSnapshot!.outcome === 'failed'
			? isEn
				? `HMR #${problemSnapshot!.sequence} failed — host stopped`
				: `HMR #${problemSnapshot!.sequence} 启动失败，应用已停止`
			: problemSnapshot!.outcome === 'restored-previous'
				? isEn
					? `HMR #${problemSnapshot!.sequence} failed — restored previous revision`
					: `HMR #${problemSnapshot!.sequence} 失败，已恢复上一版本`
				: problemSnapshot!.outcome === 'retained-previous'
					? isEn
						? `HMR #${problemSnapshot!.sequence} rejected — running previous revision`
						: `HMR #${problemSnapshot!.sequence} 未生效，仍运行上一版本`
					: isEn
						? `HMR #${problemSnapshot!.sequence} applied with plugin startup issues`
						: `HMR #${problemSnapshot!.sequence} 已应用，部分插件未能启动`

	const firstLine = (error ?? problemSnapshot?.error?.message ?? '').split('\n')[0]?.trim()
	const file = problemSnapshot?.error?.file
	const copyText = formatRuntimeUpdateError(problemSnapshot, error)
	const hasDetails = Boolean(problemSnapshot?.error)

	return (
		<div className="plx-updateBanner" data-severity={isSevere ? 'error' : 'warning'} role="alert">
			<div className="plx-updateBanner__bar">
				<IconAlertTriangle size={15} className="plx-updateBanner__icon" aria-hidden />
				<Text size="xs" fw={650} className="plx-updateBanner__title">
					{title}
				</Text>
				{file ? (
					<Text size="xs" ff="monospace" c="dimmed" truncate className="plx-updateBanner__file">
						{file}
					</Text>
				) : null}
				{firstLine ? (
					<Text size="xs" ff="monospace" truncate className="plx-updateBanner__summary">
						{firstLine}
					</Text>
				) : null}
				<Group gap={6} wrap="nowrap" ml="auto" className="plx-updateBanner__actions">
					{hasDetails && (
						<Button
							size="compact-xs"
							variant="subtle"
							color={isSevere ? 'red' : 'yellow'}
							rightSection={expanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
							onClick={() => setExpanded((value) => !value)}
						>
							{expanded ? (isEn ? 'Hide stack' : '收起堆栈') : isEn ? 'Details' : '详情'}
						</Button>
					)}
					{copyText && (
						<CopyButton value={copyText}>
							{({ copied, copy }) => (
								<Button
									size="compact-xs"
									variant="default"
									leftSection={copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
									onClick={copy}
								>
									{copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy error' : '复制错误'}
								</Button>
							)}
						</CopyButton>
					)}
					{navigation && problemSnapshot?.outcome === 'applied-with-issues' && (
						<Button
							size="compact-xs"
							variant="default"
							leftSection={<IconPuzzle size={12} />}
							onClick={() => navigation.navigate('/plugins?filter=attention')}
						>
							{isEn ? 'Failing plugins' : '异常插件'}
						</Button>
					)}
					{navigation && (
						<Button
							size="compact-xs"
							variant="light"
							color={isSevere ? 'red' : 'yellow'}
							leftSection={<IconTerminal2 size={12} />}
							onClick={() => navigation.navigate('/logs?level=problems')}
						>
							{isEn ? 'Logs' : '查看日志'}
						</Button>
					)}
					<ActionIcon
						size="xs"
						variant="subtle"
						color="gray"
						aria-label={isEn ? 'Dismiss HMR notice' : '暂时收起 HMR 提示'}
						onClick={() => setDismissedKey(incidentKey)}
					>
						<IconX size={13} />
					</ActionIcon>
				</Group>
			</div>
			{hasDetails && (
				<Collapse expanded={expanded}>
					<div className="plx-updateBanner__details">
						<Text
							size="xs"
							ff="monospace"
							style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
						>
							{problemSnapshot!.error!.message}
						</Text>
						{problemSnapshot!.error!.importChain.length > 0 && (
							<Text size="xs" c="dimmed" ff="monospace" mt={6} style={{ overflowWrap: 'anywhere' }}>
								{isEn
									? `Import chain: ${problemSnapshot!.error!.importChain.join(' → ')}`
									: `导入链：${problemSnapshot!.error!.importChain.join(' → ')}`}
							</Text>
						)}
					</div>
				</Collapse>
			)}
		</div>
	)
}
