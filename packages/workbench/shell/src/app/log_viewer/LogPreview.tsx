import { m } from '#i18n/messages'
import { Button, Stack, Text } from '@mantine/core'
import type { PluginNodeAddress } from '@pluxel/core'
import { useSyncExternalStore } from 'react'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { LogRow } from './LogRow'
import { bucketForLogLevel } from './logStreamStore'
import { useLogStream } from './useLogStream'

/** The inspector owns this reader; hiding it releases the subscription. */
export function LogPreview({
	owner,
	onlyProblems = false,
}: {
	owner: PluginNodeAddress
	onlyProblems?: boolean
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const { store, status, error, retry } = useLogStream({
		streamId: 'default',
		filter: { plugin: owner },
		capacity: onlyProblems ? 80 : 10,
		historyLimit: onlyProblems ? 80 : 10,
	})
	useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion)
	const rows = onlyProblems
		? store
				.toArray()
				.filter((line) => {
					const bucket = bucketForLogLevel(line.level)
					return bucket === 'error' || bucket === 'warning'
				})
				.slice(-10)
		: store.toArray()
	return (
		<Stack
			gap="xs"
			role="region"
			aria-label={m['logs.previewRegionAria']({}, opts)}
			style={{ minWidth: 0 }}
		>
			{error && (
				<>
					<Text size="xs" c="red" role="alert">
						{error}
					</Text>
					<Button size="compact-xs" variant="default" onClick={retry}>
						{m['common.retry']({}, opts)}
					</Button>
				</>
			)}
			{rows.length === 0 && !error && (
				<Text size="xs" c="dimmed">
					{status === 'loading'
						? m['logs.previewLoading']({}, opts)
						: onlyProblems && store.length > 0
							? m['logs.emptyFiltered']({}, opts)
							: m['logs.empty']({}, opts)}
				</Text>
			)}
			<ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
				{rows.map((line, index) => (
					<li key={`${line.epoch}:${line.seq}`}>
						<LogRow line={line} preview striped={index % 2 === 1} />
					</li>
				))}
			</ol>
		</Stack>
	)
}
