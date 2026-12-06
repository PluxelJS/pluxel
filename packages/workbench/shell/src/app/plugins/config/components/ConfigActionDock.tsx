import { m } from '#i18n'
import { ActionIcon, Badge, Button, Group, Popover, Stack, Text, Tooltip } from '@mantine/core'
import {
	IconArrowBackUp,
	IconChevronDown,
	IconDeviceFloppy,
	IconInfoCircle,
	IconRestore,
} from '@tabler/icons-react'
import { useState, type ReactNode } from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { PLUGIN_DETAIL_HOTKEY_LABELS } from '../../../workbench/shortcuts'

type ActiveState = {
	dirty: boolean
	canSubmit: boolean
	submitting: boolean
}

export type DirtySectionEntry = {
	key: string
	label: string
	pathLabel?: string
}

export function ConfigActionDock({
	activeLabel,
	activeState,
	dirtySections,
	hasMultipleSections,
	savingScope,
	canSaveAll,
	canRestoreInheritance,
	modeControl,
	onSelectSection,
	onResetSection,
	onSubmitCurrent,
	onSubmitAll,
	onResetCurrent,
	onRestoreInheritance,
}: {
	activeLabel: string
	activeState: ActiveState
	dirtySections: readonly DirtySectionEntry[]
	hasMultipleSections: boolean
	savingScope?: 'current' | 'all'
	canSaveAll: boolean
	canRestoreInheritance: boolean
	modeControl?: ReactNode
	onSelectSection?: (key: string) => void
	onResetSection?: (key: string) => void
	onSubmitCurrent: () => void
	onSubmitAll: () => void
	onResetCurrent: () => void
	onRestoreInheritance: () => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [dirtyOpen, setDirtyOpen] = useState(false)
	const saving = savingScope !== undefined
	const dirtyCount = dirtySections.length

	return (
		<div className="plx-pluginWorkbench__configActionDock">
			<div className="plx-pluginWorkbench__configActionSummary">
				{!hasMultipleSections ? (
					<Text fw={600} size="sm" className="plx-pluginWorkbench__configActionKey">
						{activeLabel}
					</Text>
				) : null}
				<span aria-live="polite">
					{dirtyCount > 0 ? (
						<Popover
							opened={dirtyOpen}
							onChange={setDirtyOpen}
							position="bottom-start"
							width={280}
							shadow="md"
						>
							<Popover.Target>
								<button
									type="button"
									className="plx-pluginWorkbench__dirtyTrigger"
									onClick={() => setDirtyOpen((open) => !open)}
									aria-expanded={dirtyOpen}
								>
									<Badge
										variant="light"
										color="yellow"
										rightSection={<IconChevronDown size={11} aria-hidden />}
									>
										{m['config.unsavedCount']({ count: dirtyCount }, opts)}
									</Badge>
								</button>
							</Popover.Target>
							<Popover.Dropdown p="xs">
								<Stack gap={6}>
									<Group justify="space-between" align="center">
										<Text size="xs" fw={600} c="dimmed">
											{m['config.unsavedSectionsTitle']({}, opts)}
										</Text>
										<Badge size="xs" variant="light" color="yellow">
											{dirtyCount}
										</Badge>
									</Group>
									<div className="plx-pluginWorkbench__dirtyList">
										{dirtySections.map((item) => (
											<div key={item.key} className="plx-pluginWorkbench__dirtyRow">
												<button
													type="button"
													className="plx-pluginWorkbench__dirtyJump"
													onClick={() => {
														onSelectSection?.(item.key)
														setDirtyOpen(false)
													}}
												>
													<span className="plx-configSectionNav__dot plx-configSectionNav__dot--dirty" />
													<span className="plx-pluginWorkbench__dirtyLabelWrap">
														<span className="plx-pluginWorkbench__dirtyLabel">{item.label}</span>
														{item.pathLabel && item.pathLabel !== item.label ? (
															<span className="plx-configSectionRail__subpath">
																{item.pathLabel}
															</span>
														) : null}
													</span>
												</button>
												{onResetSection ? (
													<Tooltip label={m['config.undo']({}, opts)} withArrow>
														<ActionIcon
															size="xs"
															variant="subtle"
															color="gray"
															disabled={saving}
															aria-label={`${m['config.undo']({}, opts)} ${item.label}`}
															onClick={() => {
																onResetSection(item.key)
																if (dirtyCount <= 1) setDirtyOpen(false)
															}}
														>
															<IconArrowBackUp size={13} />
														</ActionIcon>
													</Tooltip>
												) : null}
											</div>
										))}
									</div>
								</Stack>
							</Popover.Dropdown>
						</Popover>
					) : (
						<Badge variant="light" color="green">
							{m['config.saved']({}, opts)}
						</Badge>
					)}
				</span>
				<Tooltip label={m['config.infoHint']({}, opts)} withArrow multiline maw={280}>
					<ActionIcon
						variant="subtle"
						color="gray"
						size="xs"
						aria-label={m['config.infoAriaLabel']({}, opts)}
						className="plx-pluginWorkbench__configInfoBtn"
					>
						<IconInfoCircle size={14} />
					</ActionIcon>
				</Tooltip>
				<Text size="xs" c="dimmed" className="plx-pluginWorkbench__configShortcutHint">
					{m['config.shortcutSave']({ key: PLUGIN_DETAIL_HOTKEY_LABELS.saveCurrentConfig }, opts)}
					{hasMultipleSections
						? ` · ${m['config.shortcutSaveAll']({ key: PLUGIN_DETAIL_HOTKEY_LABELS.saveAllConfig }, opts)}`
						: ''}
				</Text>
			</div>

			<Group
				gap={6}
				wrap="wrap"
				justify="flex-end"
				className="plx-pluginWorkbench__configActionButtons"
			>
				<Button
					type="button"
					size="xs"
					variant="default"
					onClick={onResetCurrent}
					disabled={!activeState.dirty || activeState.submitting || saving}
				>
					{m['config.undo']({}, opts)}
				</Button>
				<Button
					type="button"
					size="xs"
					variant="subtle"
					leftSection={<IconRestore size={14} />}
					onClick={onRestoreInheritance}
					disabled={!canRestoreInheritance || activeState.submitting || saving}
				>
					{m['config.restoreInheritance']({}, opts)}
				</Button>
				<Button
					type="button"
					size="xs"
					leftSection={<IconDeviceFloppy size={14} />}
					onClick={onSubmitCurrent}
					loading={activeState.submitting}
					disabled={!activeState.dirty || !activeState.canSubmit || saving}
					title={`${m['config.save']({}, opts)} (${PLUGIN_DETAIL_HOTKEY_LABELS.saveCurrentConfig})`}
				>
					{m['config.save']({}, opts)}
				</Button>
				{hasMultipleSections ? (
					<Button
						type="button"
						size="xs"
						variant="light"
						onClick={onSubmitAll}
						loading={savingScope === 'all'}
						disabled={dirtyCount === 0 || saving || !canSaveAll}
						title={`${m['config.saveAll']({}, opts)} (${PLUGIN_DETAIL_HOTKEY_LABELS.saveAllConfig})`}
					>
						{m['config.saveAll']({}, opts)}
					</Button>
				) : null}
				{modeControl ? (
					<div className="plx-pluginWorkbench__configModeControl">{modeControl}</div>
				) : null}
			</Group>
		</div>
	)
}
