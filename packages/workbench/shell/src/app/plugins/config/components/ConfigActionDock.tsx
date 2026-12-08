import { m } from '#i18n'
import { ActionIcon, Badge, Button, Group, Popover, Stack, Text, Tooltip } from '@mantine/core'
import {
	IconArrowBackUp,
	IconArrowRight,
	IconChevronDown,
	IconDeviceFloppy,
	IconFilter,
	IconInfoCircle,
	IconRestore,
} from '@tabler/icons-react'
import { createAtom, useSelector, type ReadonlyAtom } from '@tanstack/react-store'
import { useState, type ReactNode } from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { PLUGIN_DETAIL_HOTKEY_LABELS } from '../../../workbench/shortcuts'

type ActiveState = {
	dirty: boolean
	canSubmit: boolean
	submitting: boolean
}

export type PendingFieldDiff = {
	path: string
	label?: string
	sensitive?: boolean
	kind: 'set' | 'remove'
	before: unknown
	after?: unknown
}

export type DirtySectionEntry = {
	key: string
	label: string
	pathLabel?: string
}

export type PendingDiffsAtom = ReadonlyAtom<Readonly<Record<string, readonly PendingFieldDiff[]>>>

const EMPTY_DIFFS_ATOM: PendingDiffsAtom = createAtom<
	Readonly<Record<string, readonly PendingFieldDiff[]>>
>({})
const MAX_PREVIEW_DIFFS_PER_SECTION = 30

export function ConfigActionDock({
	activeLabel,
	activeState,
	dirtySections,
	pendingDiffsAtom,
	hasMultipleSections,
	savingScope,
	canSaveAll,
	canRestoreInheritance,
	overridesOnly = false,
	modeControl,
	onToggleOverridesOnly,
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
	pendingDiffsAtom?: PendingDiffsAtom
	hasMultipleSections: boolean
	savingScope?: 'current' | 'all'
	canSaveAll: boolean
	canRestoreInheritance: boolean
	overridesOnly?: boolean
	modeControl?: ReactNode
	onToggleOverridesOnly?: () => void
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
	const isCleanSingleSection = !hasMultipleSections && dirtyCount === 0

	return (
		<div
			className="plx-pluginWorkbench__configActionDock"
			data-compact={isCleanSingleSection ? 'true' : undefined}
		>
			<div className="plx-pluginWorkbench__configActionSummary">
				{!hasMultipleSections ? (
					<Text fw={600} size="xs" className="plx-pluginWorkbench__configActionKey">
						{activeLabel}
					</Text>
				) : null}
				<span aria-live="polite">
					{dirtyCount > 0 ? (
						<Popover
							opened={dirtyOpen}
							onChange={setDirtyOpen}
							position="bottom-start"
							width={380}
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
										size="sm"
										variant="light"
										color="yellow"
										rightSection={<IconChevronDown size={11} aria-hidden />}
									>
										{m['config.unsavedCount']({ count: dirtyCount }, opts)}
									</Badge>
								</button>
							</Popover.Target>
							<Popover.Dropdown p="xs" className="plx-pluginWorkbench__dirtyPopover">
								{dirtyOpen ? (
									<DirtyChangesPopoverContent
										dirtySections={dirtySections}
										pendingDiffsAtom={pendingDiffsAtom ?? EMPTY_DIFFS_ATOM}
										saving={saving}
										onSelectSection={(key) => {
											onSelectSection?.(key)
											setDirtyOpen(false)
										}}
										onResetSection={
											onResetSection
												? (key) => {
														onResetSection(key)
														if (dirtyCount <= 1) setDirtyOpen(false)
													}
												: undefined
										}
									/>
								) : null}
							</Popover.Dropdown>
						</Popover>
					) : (
						<Badge size="sm" variant="light" color="green">
							{m['config.saved']({}, opts)}
						</Badge>
					)}
				</span>
				<Tooltip
					label={`${m['config.infoHint']({}, opts)} (${m['config.shortcutSave']({ key: PLUGIN_DETAIL_HOTKEY_LABELS.saveCurrentConfig }, opts)}${hasMultipleSections ? ` · ${m['config.shortcutSaveAll']({ key: PLUGIN_DETAIL_HOTKEY_LABELS.saveAllConfig }, opts)}` : ''})`}
					withArrow
					multiline
					maw={300}
				>
					<ActionIcon
						variant="subtle"
						color="gray"
						size="xs"
						aria-label={m['config.infoAriaLabel']({}, opts)}
						className="plx-pluginWorkbench__configInfoBtn"
					>
						<IconInfoCircle size={13} />
					</ActionIcon>
				</Tooltip>
			</div>

			<Group
				gap={4}
				wrap="wrap"
				justify="flex-end"
				className="plx-pluginWorkbench__configActionButtons"
			>
				<Button
					type="button"
					size="compact-xs"
					variant="default"
					onClick={onResetCurrent}
					disabled={!activeState.dirty || activeState.submitting || saving}
				>
					{m['config.undo']({}, opts)}
				</Button>
				<Button
					type="button"
					size="compact-xs"
					variant="subtle"
					leftSection={<IconRestore size={13} />}
					onClick={onRestoreInheritance}
					disabled={!canRestoreInheritance || activeState.submitting || saving}
				>
					{m['config.restoreInheritance']({}, opts)}
				</Button>
				<Button
					type="button"
					size="compact-xs"
					leftSection={<IconDeviceFloppy size={13} />}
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
						size="compact-xs"
						variant="light"
						onClick={onSubmitAll}
						loading={savingScope === 'all'}
						disabled={dirtyCount === 0 || saving || !canSaveAll}
						title={`${m['config.saveAll']({}, opts)} (${PLUGIN_DETAIL_HOTKEY_LABELS.saveAllConfig})`}
					>
						{m['config.saveAll']({}, opts)}
					</Button>
				) : null}
				{onToggleOverridesOnly ? (
					<Tooltip label={m['config.filterOverridesOnlyTooltip']({}, opts)} withArrow>
						<Button
							type="button"
							size="compact-xs"
							variant={overridesOnly ? 'light' : 'default'}
							leftSection={<IconFilter size={12} aria-hidden />}
							aria-pressed={overridesOnly}
							onClick={onToggleOverridesOnly}
						>
							{m['config.filterOverridesOnly']({}, opts)}
						</Button>
					</Tooltip>
				) : null}
				{modeControl ? (
					<div className="plx-pluginWorkbench__configModeControl">{modeControl}</div>
				) : null}
			</Group>
		</div>
	)
}

function DirtyChangesPopoverContent({
	dirtySections,
	pendingDiffsAtom,
	saving,
	onSelectSection,
	onResetSection,
}: {
	dirtySections: readonly DirtySectionEntry[]
	pendingDiffsAtom: PendingDiffsAtom
	saving: boolean
	onSelectSection?: (key: string) => void
	onResetSection?: (key: string) => void
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const diffsBySection = useSelector(pendingDiffsAtom)
	const inheritedLabel = m['config.changesInherited']({}, opts)
	const removedLabel = m['config.changesRemoved']({}, opts)
	const beforeLabel = m['config.changesBefore']({}, opts)
	const afterLabel = m['config.changesAfter']({}, opts)
	const totalFieldChanges = dirtySections.reduce(
		(sum, section) => sum + (diffsBySection[section.key]?.length ?? 0),
		0,
	)

	return (
		<Stack gap={6}>
			<Group justify="space-between" align="center" gap="xs">
				<Text size="xs" fw={600} c="dimmed">
					{m['config.changesPreviewTitle']({}, opts)}
				</Text>
				<Badge size="xs" variant="light" color="yellow">
					{totalFieldChanges > 0
						? m['config.changesFieldCount']({ count: totalFieldChanges }, opts)
						: dirtySections.length}
				</Badge>
			</Group>
			<div className="plx-pluginWorkbench__dirtyList">
				{dirtySections.map((item) => {
					const diffs = diffsBySection[item.key] ?? []
					const visibleDiffs = diffs.slice(0, MAX_PREVIEW_DIFFS_PER_SECTION)
					const hiddenCount = diffs.length - visibleDiffs.length
					return (
						<div key={item.key} className="plx-pluginWorkbench__dirtySection">
							<div className="plx-pluginWorkbench__dirtyRow">
								<button
									type="button"
									className="plx-pluginWorkbench__dirtyJump"
									onClick={() => onSelectSection?.(item.key)}
								>
									<span className="plx-configSectionNav__dot plx-configSectionNav__dot--dirty" />
									<span className="plx-pluginWorkbench__dirtyLabelWrap">
										<span className="plx-pluginWorkbench__dirtyLabel">{item.label}</span>
										{item.pathLabel && item.pathLabel !== item.label ? (
											<span className="plx-configSectionRail__subpath">{item.pathLabel}</span>
										) : null}
									</span>
									{diffs.length > 0 ? (
										<Badge size="xs" variant="light" color="gray">
											{m['config.changesFieldCount']({ count: diffs.length }, opts)}
										</Badge>
									) : null}
								</button>
								{onResetSection ? (
									<Tooltip label={m['config.undo']({}, opts)} withArrow>
										<ActionIcon
											size="xs"
											variant="subtle"
											color="gray"
											disabled={saving}
											aria-label={`${m['config.undo']({}, opts)} ${item.label}`}
											onClick={() => onResetSection(item.key)}
										>
											<IconArrowBackUp size={13} />
										</ActionIcon>
									</Tooltip>
								) : null}
							</div>
							{visibleDiffs.length > 0 ? (
								<div className="plx-pluginWorkbench__dirtyDiffList">
									{visibleDiffs.map((diff) => {
										const beforeText = formatDiffValue(diff.before, diff.sensitive, inheritedLabel)
										const afterText =
											diff.kind === 'remove'
												? removedLabel
												: formatDiffValue(diff.after, diff.sensitive, inheritedLabel)
										const displayPath =
											diff.label && diff.label !== diff.path
												? `${diff.label} · ${diff.path}`
												: diff.path
										return (
											<div key={diff.path} className="plx-pluginWorkbench__dirtyDiffRow">
												<span className="plx-pluginWorkbench__dirtyDiffPath" title={diff.path}>
													{displayPath}
												</span>
												<div className="plx-pluginWorkbench__dirtyDiffValues">
													<span
														className="plx-pluginWorkbench__dirtyDiffBefore"
														data-inherited={diff.before === undefined ? 'true' : undefined}
														title={`${beforeLabel}: ${beforeText}`}
													>
														{beforeText}
													</span>
													<IconArrowRight
														size={11}
														className="plx-pluginWorkbench__dirtyDiffArrow"
														aria-hidden
													/>
													<span
														className={
															diff.kind === 'remove'
																? 'plx-pluginWorkbench__dirtyDiffAfter plx-pluginWorkbench__dirtyDiffAfter--removed'
																: 'plx-pluginWorkbench__dirtyDiffAfter'
														}
														title={`${afterLabel}: ${afterText}`}
													>
														{afterText}
													</span>
												</div>
											</div>
										)
									})}
									{hiddenCount > 0 ? (
										<Text size="xs" c="dimmed" px={6}>
											+{hiddenCount}
										</Text>
									) : null}
								</div>
							) : (
								<Text size="xs" c="dimmed" px={6} py={2}>
									{m['config.changesPreviewEmpty']({}, opts)}
								</Text>
							)}
						</div>
					)
				})}
			</div>
		</Stack>
	)
}

function formatDiffValue(
	value: unknown,
	sensitive: boolean | undefined,
	inheritedLabel: string,
): string {
	if (value === undefined) return inheritedLabel
	if (sensitive) {
		if (typeof value === 'string' && value.length === 0) return '""'
		return '••••••••'
	}
	if (value === null) return 'null'
	if (typeof value === 'boolean') return value ? 'true' : 'false'
	if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value)
	if (typeof value === 'bigint') return `${value}n`
	if (typeof value === 'string') {
		const singleLine = value.replaceAll(/\r?\n/g, '↵')
		const truncated = singleLine.length > 40 ? `${singleLine.slice(0, 39)}…` : singleLine
		return JSON.stringify(truncated)
	}
	if (value instanceof Date) return value.toISOString()
	try {
		const json = JSON.stringify(value, (_key, item: unknown) =>
			typeof item === 'bigint' ? `${item}n` : item,
		)
		if (json === undefined) return Object.prototype.toString.call(value)
		return json.length > 56 ? `${json.slice(0, 55)}…` : json
	} catch {
		return Object.prototype.toString.call(value)
	}
}
