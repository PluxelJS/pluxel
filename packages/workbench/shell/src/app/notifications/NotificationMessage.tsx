import { m } from '#i18n'
import { Button, CopyButton, Stack } from '@mantine/core'
import type { ReactNode } from 'react'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'

export function NotificationMessage({
	message,
	copyText,
}: {
	message: ReactNode
	copyText: string
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	return (
		<Stack gap={6}>
			<div style={{ userSelect: 'text', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
				{message}
			</div>
			<CopyButton value={copyText}>
				{({ copied, copy }) => (
					<Button
						variant="subtle"
						size="compact-xs"
						onClick={copy}
						style={{ alignSelf: 'flex-start' }}
					>
						{copied
							? m['common.copied']({}, opts)
							: locale === 'en'
								? 'Copy notification'
								: '复制通知'}
					</Button>
				)}
			</CopyButton>
		</Stack>
	)
}
