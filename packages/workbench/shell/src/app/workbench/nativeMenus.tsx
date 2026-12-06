import { baseLocale, m, type Locale } from '#i18n'
import { readPanelIdentity } from './panelTabs'
import { NumberInput } from '@mantine/core'
import { IconDots, IconLayoutColumns, IconPin, IconX } from '@tabler/icons-react'
import {
	Actions,
	BorderNode,
	ContextMenuBuilder,
	DockLocation,
	I18nLabel,
	I18nLabelDefaults,
	TabGroupNode,
	TabNode,
	TabSetNode,
	type Action,
	type PopupMenuEntry,
} from 'flexlayout-react'
import { useMemo } from 'react'
import { beside, type WorkbenchProps } from '@worksplit/react'
import type { WorkspaceSession } from './session'

function buildNativeLabels(locale: Locale): Partial<Record<I18nLabel, string>> {
	const opts = { locale }
	return {
		[I18nLabel.Close_Tab]: m['nav.menu.closeTab']({}, opts),
		[I18nLabel.Pinned_Tab]: m['nav.menu.pinnedTab']({}, opts),
		[I18nLabel.Rename_Tab]: m['nav.menu.renameTab']({}, opts),
		[I18nLabel.Close_Tabset]: m['nav.menu.closeTabset']({}, opts),
		[I18nLabel.Active_Tabset]: m['nav.menu.activeTabset']({}, opts),
		[I18nLabel.Move_Tabset]: m['nav.menu.moveTabset']({}, opts),
		[I18nLabel.Move_Tabs]: m['nav.menu.moveTabs']({}, opts),
		[I18nLabel.Move_Group]: m['nav.menu.moveGroup']({}, opts),
		[I18nLabel.Maximize]: m['nav.menu.maximize']({}, opts),
		[I18nLabel.Restore]: m['nav.menu.restore']({}, opts),
		[I18nLabel.Overflow_Menu_Tooltip]: m['nav.menu.overflowTooltip']({}, opts),
		[I18nLabel.Splitter]: m['nav.menu.splitter']({}, opts),
		[I18nLabel.Error_rendering_component]: m['nav.menu.errorRendering']({}, opts),
		[I18nLabel.Error_rendering_component_retry]: m['nav.menu.errorRetry']({}, opts),
		[I18nLabel.Menu_Rename]: m['nav.menu.renameTab']({}, opts),
		[I18nLabel.Menu_Pin]: m['nav.menu.pin']({}, opts),
		[I18nLabel.Menu_Unpin]: m['nav.menu.unpin']({}, opts),
		[I18nLabel.Menu_Maximize]: m['nav.menu.maximize']({}, opts),
		[I18nLabel.Menu_Restore]: m['nav.menu.restore']({}, opts),
		[I18nLabel.Menu_Overlay]: m['nav.menu.overlay']({}, opts),
		[I18nLabel.Menu_Split]: m['nav.menu.split']({}, opts),
		[I18nLabel.Menu_Close_All]: m['nav.menu.closeAll']({}, opts),
		[I18nLabel.Menu_Close_Right]: m['nav.menu.closeRight']({}, opts),
		[I18nLabel.Menu_Close_Others]: m['nav.menu.closeOthers']({}, opts),
		[I18nLabel.Menu_Add_To_New_Group]: m['nav.menu.addToNewGroup']({}, opts),
		[I18nLabel.Menu_Add_To_Group]: m['nav.menu.addToGroup']({}, opts),
		[I18nLabel.Menu_Remove_From_Group]: m['nav.menu.removeFromGroup']({}, opts),
		[I18nLabel.Menu_Ungroup]: m['nav.menu.ungroup']({}, opts),
		[I18nLabel.Menu_Expand]: m['nav.menu.expand']({}, opts),
		[I18nLabel.Menu_Collapse]: m['nav.menu.collapse']({}, opts),
		[I18nLabel.Rename_Group]: m['nav.menu.renameGroup']({}, opts),
		[I18nLabel.Group_Color]: m['nav.menu.groupColor']({}, opts),
		[I18nLabel.Group_Pill_Tooltip]: m['nav.menu.groupPillTooltip']({}, opts),
		[I18nLabel.Group_Name_Label]: m['nav.menu.groupNameLabel']({}, opts),
		[I18nLabel.Group_Name_Placeholder]: m['nav.menu.groupNamePlaceholder']({}, opts),
		[I18nLabel.Group_Color_N]: m['nav.menu.groupColorN']({}, opts),
		[I18nLabel.Group_Default_Name]: m['nav.menu.groupDefaultName']({}, opts),
	}
}

export function nativeLabel(key: string, locale: Locale = baseLocale): string {
	const labels = buildNativeLabels(locale)
	return labels[key as I18nLabel] ?? I18nLabelDefaults[key] ?? key
}

/** Worksplit owns menu lifetime, guarded actions and focus handoff; Shell supplies language and business tools. */
export function useNativeMenus(session: WorkspaceSession, locale: Locale = baseLocale) {
	return useMemo(() => {
		const opts = { locale }
		const labels = buildNativeLabels(locale)
		const translate = (key: string) => labels[key as I18nLabel] ?? I18nLabelDefaults[key] ?? key
		return {
			native: {
				i18nTranslator: translate,
				keyMap: {
					closeTab: 'Ctrl+Delete',
					renameTab: 'F2',
					focusTabToggle: 'F6',
					focusNextTabset: 'Ctrl+F6',
					focusPreviousTabset: 'Ctrl+Shift+F6',
					closeOverlayBorder: 'Escape',
				},
				icons: {
					close: <IconX size={14} />,
					pin: <IconPin size={14} />,
					more: <IconDots size={16} />,
					maximize: <IconLayoutColumns size={15} />,
				},
			} satisfies NonNullable<WorkbenchProps['native']>,
			menus: {
				labels: {
					keepOpen: m['nav.menu.keepOpen']({}, opts),
					duplicate: m['nav.menu.duplicate']({}, opts),
					splitRight: m['nav.menu.splitRight']({}, opts),
					splitDown: m['nav.menu.splitDown']({}, opts),
					closeGroup: m['nav.menu.closeGroup']({}, opts),
				},
				transform: ({ node, items, instance }) => {
					const dispatch = (action: Action) => {
						void instance.dispatch(action).then((result) => session.check(result))
					}
					const actionItem = (key: string, label: string, action: Action): PopupMenuEntry => ({
						key,
						label,
						disabled: !instance.canDispatch(action),
						onSelect: () => dispatch(action),
					})
					if (node instanceof TabNode) {
						const panel = readPanelIdentity(node.toJson())
						if (panel || node.getId() === 'navigation' || node.getId() === 'plugin-inspector')
							return [
								...items.filter((item) => item.type !== 'divider' && item.key === 'close'),
								{
									key: 'toggle-tool',
									label: session.isToolVisible(node.getId())
										? m['nav.menu.hidePanel']({}, opts)
										: m['nav.menu.showPanel']({}, opts),
									onSelect: () => {
										void session
											.toggleTool(node.getId())
											.catch((error: unknown) => session.report(error))
									},
								},
							]
						items.push(
							...new ContextMenuBuilder(node, { includeDisabled: true, onAction: dispatch })
								.add('closeAll')
								.build(),
						)
						if (instance.getDocument(node.getId()))
							items.push({
								key: 'duplicate-right',
								label: m['nav.menu.duplicateRight']({}, opts),
								onSelect: () => {
									void instance
										.duplicate(node.getId(), {
											destination: beside({ direction: DockLocation.RIGHT }),
										})
										.then((result) => session.check(result))
										.catch((error: unknown) => session.report(error))
								},
							})
					}
					if (node instanceof BorderNode) {
						const first = node.getTabNodes()[0]
						if (first)
							items.push(
								actionItem(
									'toggle-border',
									node.getSelected() >= 0
										? m['nav.menu.hideBorder']({}, opts)
										: m['nav.menu.showBorder']({}, opts),
									Actions.updateNodeAttributes(node.getId(), {
										selected: node.getSelected() >= 0 ? -1 : 0,
									}),
								),
							)
						items.push({
							key: 'border-size',
							content: (
								<NumberInput
									label={m['nav.menu.borderSize']({}, opts)}
									size="xs"
									min={Math.max(100, node.getMinSize())}
									max={Math.min(1200, node.getMaxSize())}
									defaultValue={node.getSize()}
									onChange={(size) => {
										if (typeof size === 'number')
											dispatch(Actions.adjustBorderSplit(node.getId(), size))
									}}
								/>
							),
						})
						return items
					}
					const parent = node.getParent()
					const container = parent instanceof TabGroupNode ? parent.getParent() : parent
					if (node instanceof TabGroupNode && container instanceof TabSetNode)
						for (const [key, direction, label] of [
							['splitRight', DockLocation.RIGHT, m['nav.menu.splitGroupRight']({}, opts)],
							['splitDown', DockLocation.BOTTOM, m['nav.menu.splitGroupDown']({}, opts)],
						] as const)
							items.push(
								actionItem(
									key,
									label,
									Actions.moveNode(node.getId(), container.getId(), direction, -1),
								),
							)
					for (const [index, destination] of instance
						.getContainers()
						.filter(
							(candidate) =>
								candidate.kind === 'tabset' &&
								candidate.node !== node &&
								candidate.node !== container,
						)
						.entries()) {
						const action = Actions.moveNode(node.getId(), destination.id, DockLocation.CENTER, -1)
						const name =
							(destination.node instanceof TabSetNode ? destination.node.getName() : undefined) ||
							m['nav.menu.tabContainer']({ index: index + 1 }, opts)
						items.push({
							key: `move-${destination.id}`,
							label: m['nav.menu.moveTo']({ name }, opts),
							disabled: !instance.canDispatch(action),
							onSelect: () => {
								if (instance.model.getNodeById(destination.id) === destination.node)
									dispatch(action)
							},
						})
					}
					return items
				},
			} satisfies NonNullable<WorkbenchProps['menus']>,
		}
	}, [locale, session])
}
