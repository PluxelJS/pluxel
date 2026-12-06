import { m } from '#i18n'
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
	const isEn = locale === 'en'
	const audit = useMatch({
		from: '/_workbench/security/audit',
		shouldThrow: false,
		select: () => true,
	})
	return (
		<DocumentTabs
			title={m['nav.pages.security']({}, opts)}
			label={isEn ? 'Security' : '安全中心'}
			value={audit ? 'audit' : 'access'}
			sections={[
				{ value: 'access', label: isEn ? 'Access & Vault' : '访问与密钥库', to: '/security' },
				{ value: 'audit', label: isEn ? 'Audit Log' : '审计记录', to: '/security/audit' },
			]}
		>
			<Outlet />
		</DocumentTabs>
	)
}
