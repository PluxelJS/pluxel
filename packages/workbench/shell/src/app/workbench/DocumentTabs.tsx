import { Group, Tabs, Title } from '@mantine/core'
import { useRouter } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useWorkspaceSession } from './workspaceContext'

type DocumentSection = {
	value: string
	label: string
	icon?: ReactNode
	to: string
	search?: Readonly<Record<string, unknown>>
}

export function DocumentTabs({
	title,
	label,
	value,
	sections,
	actions,
	panelMode = 'padded',
	children,
}: {
	title: string
	label: string
	value: string
	sections: readonly DocumentSection[]
	actions?: ReactNode
	panelMode?: 'padded' | 'flush' | 'flush-scroll'
	children: ReactNode
}) {
	const router = useRouter()
	const session = useWorkspaceSession()
	return (
		<Tabs
			className="plx-document-tabs plx-document-tabs--compact"
			value={value}
			keepMounted={false}
			activateTabWithKeyboard={false}
			onChange={(next) => {
				const section = sections.find((item) => item.value === next)
				if (section && next !== value) {
					void router
						.navigate({ to: section.to, search: section.search })
						.catch((error: unknown) => session.report(error))
				}
			}}
		>
			<header className="plx-document-tabs__header">
				<Group
					className="plx-document-tabs__heading"
					justify="space-between"
					align="center"
					gap="xs"
					wrap="wrap"
				>
					<Title order={1} size="h3" className="plx-document-tabs__title">
						{title}
					</Title>
					{actions}
				</Group>
				<Tabs.List className="plx-document-tabs__list" aria-label={label}>
					{sections.map((section) => (
						<Tabs.Tab key={section.value} value={section.value} leftSection={section.icon}>
							{section.label}
						</Tabs.Tab>
					))}
				</Tabs.List>
			</header>
			{sections.map((section) => (
				<Tabs.Panel
					key={section.value}
					value={section.value}
					className="plx-document-tabs__panel"
					data-panel-mode={panelMode !== 'padded' ? panelMode : undefined}
				>
					{children}
				</Tabs.Panel>
			))}
		</Tabs>
	)
}
