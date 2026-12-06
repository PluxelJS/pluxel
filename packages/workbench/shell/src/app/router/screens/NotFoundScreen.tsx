import { m } from '#i18n'
import { Center, Stack, Text, Title } from '@mantine/core'
import { EmptyState } from '../../../components'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { useCurrentPathname } from '../useCurrentRoute'

export function NotFoundScreen({ pathname }: { pathname?: string } = {}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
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
							: isEn
								? 'Route not found'
								: '未找到路由'
					}
					minHeight={220}
				/>
				<Title order={6} c="dimmed">
					{isEn ? 'Possible reasons' : '可能的原因'}
				</Title>
				<Text size="sm" c="dimmed" ta="center">
					{isEn
						? 'The link may have a typo, or the plugin/extension has been unloaded.'
						: '链接拼写错误，或插件/扩展已卸载。'}
				</Text>
			</Stack>
		</Center>
	)
}
