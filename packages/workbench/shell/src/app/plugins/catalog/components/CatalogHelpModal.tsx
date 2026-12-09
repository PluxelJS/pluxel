import { m } from '#i18n/messages'
import { Badge, Group, Modal, Stack, Text } from '@mantine/core'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import {
	catalogShortcutItems,
	pluginDetailShortcutItems,
	workbenchShortcutItems,
} from '../../../workbench/shortcuts'

type CatalogHelpModalProps = {
	opened: boolean
	onClose: () => void
}

export function CatalogHelpModal({ opened, onClose }: CatalogHelpModalProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const searchTokens = [
		[m['catalog.syntaxKeyword']({}, opts), m['catalog.syntaxKeywordDesc']({}, opts)],
		[m['catalog.syntaxPackage']({}, opts), m['catalog.syntaxPackageDesc']({}, opts)],
		[m['catalog.syntaxRef']({}, opts), m['catalog.syntaxRefDesc']({}, opts)],
		[m['catalog.syntaxExec']({}, opts), m['catalog.syntaxExecDesc']({}, opts)],
	] as const

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			title={m['catalog.helpTitle']({}, opts)}
			centered
			size="lg"
		>
			<Stack gap="md">
				<Stack gap="xs">
					<Text fw={700} size="sm">
						{m['catalog.helpWorkbenchKeys']({}, opts)}
					</Text>
					{workbenchShortcutItems(locale).map(([key, description]) => (
						<Group key={key} justify="space-between" align="center" wrap="nowrap">
							<Badge variant="light" color="grape" size="sm">
								{key}
							</Badge>
							<Text size="sm" c="dimmed" style={{ flex: 1 }}>
								{description}
							</Text>
						</Group>
					))}
				</Stack>

				<Stack gap="xs">
					<Text fw={700} size="sm">
						{m['catalog.helpCatalogKeys']({}, opts)}
					</Text>
					{catalogShortcutItems(locale).map(([key, description]) => (
						<Group key={key} justify="space-between" align="center" wrap="nowrap">
							<Badge variant="light" color="gray" size="sm">
								{key}
							</Badge>
							<Text size="sm" c="dimmed" style={{ flex: 1 }}>
								{description}
							</Text>
						</Group>
					))}
				</Stack>

				<Stack gap="xs">
					<Text fw={700} size="sm">
						{m['catalog.helpDetailKeys']({}, opts)}
					</Text>
					{pluginDetailShortcutItems(locale).map(([key, description]) => (
						<Group key={key} justify="space-between" align="center" wrap="nowrap">
							<Badge variant="light" color="teal" size="sm">
								{key}
							</Badge>
							<Text size="sm" c="dimmed" style={{ flex: 1 }}>
								{description}
							</Text>
						</Group>
					))}
				</Stack>

				<Stack gap="xs">
					<Text fw={700} size="sm">
						{m['catalog.helpSearchSyntax']({}, opts)}
					</Text>
					{searchTokens.map(([token, description]) => (
						<Group key={token} justify="space-between" align="center" wrap="nowrap">
							<Badge variant="light" color="blue" size="sm">
								{token}
							</Badge>
							<Text size="sm" c="dimmed" style={{ flex: 1 }}>
								{description}
							</Text>
						</Group>
					))}
				</Stack>
			</Stack>
		</Modal>
	)
}
