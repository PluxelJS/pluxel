import { m } from '#i18n'
import { Center } from '@mantine/core'
import { ErrorState } from '../../../components'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'

export function RouteErrorScreen({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const message =
		error instanceof Error
			? error.message
			: typeof error === 'string'
				? error
				: locale === 'en'
					? 'Unknown error'
					: '未知错误'
	return (
		<Center style={{ flex: 1 }}>
			<ErrorState
				title={m['nav.routeErrorTitle']({}, opts)}
				message={message}
				onRetry={onRetry}
				minHeight={240}
			/>
		</Center>
	)
}
