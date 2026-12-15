import { m } from '#i18n/messages'
import { Autocomplete, Button, Group, Popover, Stack, Text, TextInput } from '@mantine/core'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys } from '../managementQuery'
import { type LogsSearch, validateLogsSearch } from '../router/logsSearch'

/** Draft edits stay local until Apply; the parent owns the applied URL state. */
export function LogFilters({
	search,
	onApply,
}: {
	search: LogsSearch
	onApply(search: LogsSearch): void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [opened, setOpened] = useState(false)
	const [draft, setDraft] = useState(search)
	const management = useRuntimeManagementClient()
	const streams = useQuery({
		queryKey: managementQueryKeys.logStreams(),
		queryFn: () => management.logs.streams(),
		enabled: opened,
	})
	const count = [search.stream, search.displayName, search.context, search.category].filter(
		Boolean,
	).length
	return (
		<Popover opened={opened} onChange={setOpened} position="bottom-start" width={320}>
			<Popover.Target>
				<Button
					size="compact-xs"
					variant={count ? 'light' : 'default'}
					onClick={() => {
						setDraft(search)
						setOpened(!opened)
					}}
				>
					{count ? m['logs.filterButtonCount']({ count }, opts) : m['logs.filterButton']({}, opts)}
				</Button>
			</Popover.Target>
			<Popover.Dropdown
				style={{ maxWidth: 'calc(100vw - 24px)', maxHeight: '70dvh', overflowY: 'auto' }}
			>
				<form
					onSubmit={(event) => {
						event.preventDefault()
						onApply(validateLogsSearch(draft))
						setOpened(false)
					}}
				>
					<Stack gap="sm">
						<Autocomplete
							label={m['logs.streamLabel']({}, opts)}
							value={draft.stream ?? 'default'}
							data={[
								...new Set([
									'default',
									...(streams.data?.streams.map((item) => item.streamId) ?? []),
								]),
							]}
							onChange={(stream) => setDraft({ ...draft, stream })}
						/>
						{streams.isError && (
							<Text size="xs" c="red" role="alert">
								{m['logs.streamLoadFailed']({}, opts)}{' '}
								<Button size="compact-xs" variant="subtle" onClick={() => void streams.refetch()}>
									{m['common.retry']({}, opts)}
								</Button>
							</Text>
						)}
						<TextInput
							label={m['logs.displayNameLabel']({}, opts)}
							value={draft.displayName ?? ''}
							onChange={(event) => setDraft({ ...draft, displayName: event.currentTarget.value })}
						/>
						<TextInput
							label={m['logs.contextLabel']({}, opts)}
							value={draft.context ?? ''}
							onChange={(event) => setDraft({ ...draft, context: event.currentTarget.value })}
						/>
						<TextInput
							label={m['logs.categoryLabel']({}, opts)}
							placeholder={m['logs.categoryPlaceholder']({}, opts)}
							value={draft.category ?? ''}
							onChange={(event) => setDraft({ ...draft, category: event.currentTarget.value })}
						/>
						<Group justify="space-between">
							<Button
								size="compact-xs"
								variant="subtle"
								onClick={() => {
									onApply({ plugin: search.plugin })
									setOpened(false)
								}}
							>
								{m['logs.clearExtraFilters']({}, opts)}
							</Button>
							<Button size="compact-xs" type="submit">
								{m['logs.applyFilters']({}, opts)}
							</Button>
						</Group>
					</Stack>
				</form>
			</Popover.Dropdown>
		</Popover>
	)
}
