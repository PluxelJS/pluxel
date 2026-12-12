import { m } from '#i18n/messages'
import { createFileRoute, Outlet, useMatch } from '@tanstack/react-router'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { DocumentTabs } from '../../workbench/DocumentTabs'

export const Route = createFileRoute('/_workbench/security')({
	staticData: { worksplit: { title: '认证与安全' } },
	component: SecurityRoute,
})

function SecurityRoute() {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const audit = useMatch({
		from: '/_workbench/security/audit',
		shouldThrow: false,
		select: () => true,
	})
	return (
		<DocumentTabs
			title={m['nav.pages.security']({}, opts)}
			label={m['security.security']({}, { locale })}
			value={audit ? 'audit' : 'access'}
			sections={[
				{ value: 'access', label: m['security.managementAccessTitle']({}, opts), to: '/security' },
				{ value: 'audit', label: m['nav.pages.securityAudit']({}, opts), to: '/security/audit' },
			]}
		>
			<Outlet />
		</DocumentTabs>
	)
}
