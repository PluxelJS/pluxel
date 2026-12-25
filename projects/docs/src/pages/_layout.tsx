import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { getPressContext } from 'fumapress'
import type { ReactNode } from 'react'
import type app from '../../press.config'

export default async function Layout({ children }: { children: ReactNode }) {
	const layoutProps = await getPressContext<typeof app>().getLayoutProps({ lang: undefined })
	return <HomeLayout {...layoutProps}>{children}</HomeLayout>
}
