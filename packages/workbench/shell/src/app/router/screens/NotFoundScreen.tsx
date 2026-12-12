import { m } from '#i18n/messages'
import { Center, Stack, Text, Title } from '@mantine/core'
import { EmptyState } from '../../../components'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { useCurrentPathname } from '../useCurrentRoute'

export function NotFoundScreen({ pathname }: { pathname?: string } = {}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const routerPathname = useCurrentPathname()
	const path = pathname ?? routerPathname
	return (
		<Center style={{ flex: 1 }}>
			<Stack align="center" gap="xs" maw={520}>
				<EmptyState
					title={m['nav.routeNotFoundTitle']({}, opts)}
					description={
						path
							? m['nav.routeNotFoundDesc']({ path }, opts)
							: m['nav.routeNotFound']({}, { locale })
					}
					minHeight={220}
				/>
				<Title order={6} c="dimmed">
					{m['nav.possibleReasons']({}, { locale })}
				</Title>
				<Text size="sm" c="dimmed" ta="center">
					{m['nav.theLinkMayHaveA']({}, { locale })}
				</Text>
			</Stack>
		</Center>
	)
}
