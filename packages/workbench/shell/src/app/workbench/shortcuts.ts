import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import { formatForDisplay } from '@tanstack/react-hotkeys'

export const WORKBENCH_HOTKEYS = {
	showNavigation: 'Mod+B',
	toggleBottomPanel: 'Mod+J',
	commandPalette: 'Mod+K',
	focusSearch: 'Mod+P',
	closeActiveTab: 'Mod+W',
	prevTab: 'Mod+Shift+[BracketLeft]',
	nextTab: 'Mod+Shift+[BracketRight]',
	maximize: 'Mod+Shift+M',
} as const

export const WORKBENCH_HOTKEY_LABELS = {
	showNavigation: formatForDisplay(WORKBENCH_HOTKEYS.showNavigation),
	toggleBottomPanel: formatForDisplay(WORKBENCH_HOTKEYS.toggleBottomPanel),
	commandPalette: formatForDisplay(WORKBENCH_HOTKEYS.commandPalette),
	focusSearch: formatForDisplay(WORKBENCH_HOTKEYS.focusSearch),
	closeActiveTab: formatForDisplay(WORKBENCH_HOTKEYS.closeActiveTab),
	prevTab: formatForDisplay(WORKBENCH_HOTKEYS.prevTab),
	nextTab: formatForDisplay(WORKBENCH_HOTKEYS.nextTab),
	maximize: formatForDisplay(WORKBENCH_HOTKEYS.maximize),
}

export function workbenchShortcutItems(locale: Locale = baseLocale) {
	const options = { locale }
	return [
		[
			`${WORKBENCH_HOTKEY_LABELS.commandPalette} / ${WORKBENCH_HOTKEY_LABELS.focusSearch}`,
			m['keyboard.palette']({}, options),
		],
		['↑ / ↓', m['keyboard.result']({}, options)],
		[WORKBENCH_HOTKEY_LABELS.showNavigation, m['keyboard.sidebar']({}, options)],
		[WORKBENCH_HOTKEY_LABELS.toggleBottomPanel, m['nav.toggleBottomConsoleLogs']({}, { locale })],
		[WORKBENCH_HOTKEY_LABELS.closeActiveTab, m['keyboard.closeActive']({}, options)],
		[WORKBENCH_HOTKEY_LABELS.prevTab, m['keyboard.previous']({}, options)],
		[WORKBENCH_HOTKEY_LABELS.nextTab, m['keyboard.next']({}, options)],
		[WORKBENCH_HOTKEY_LABELS.maximize, m['keyboard.maximize']({}, options)],
		[`Shift + F10 / ${m['keyboard.menuKey']({}, options)}`, m['keyboard.menu']({}, options)],
		['F2', m['keyboard.rename']({}, options)],
		['Ctrl + Delete', m['keyboard.closeFocused']({}, options)],
		['F6', m['keyboard.focusContent']({}, options)],
		['Ctrl + F6 / Ctrl + Shift + F6', m['keyboard.focusGroup']({}, options)],
	] as const
}

const CATALOG_HOTKEY_LABELS = {
	focusSearch: formatForDisplay('Mod+F'),
	selectAll: formatForDisplay('Mod+A'),
}

export function catalogShortcutItems(locale: Locale = baseLocale) {
	const options = { locale }
	return [
		['/', m['keyboard.catFocusSearch']({}, options)],
		[CATALOG_HOTKEY_LABELS.focusSearch, m['keyboard.catFocusSearch']({}, options)],
		['Esc', m['keyboard.catEsc']({}, options)],
		['Alt + 1 / 2 / 3', m['keyboard.catStatusFilter']({}, options)],
		['↑ / ↓', m['keyboard.catMoveFocus']({}, options)],
		['Shift + ↑ / ↓', m['keyboard.catRangeSelect']({}, options)],
		['Enter', m['keyboard.catOpenPlugin']({}, options)],
		['Space', m['keyboard.catToggleSelect']({}, options)],
		[CATALOG_HOTKEY_LABELS.selectAll, m['keyboard.catSelectAll']({}, options)],
		['M / U', m['keyboard.catMoveGroup']({}, options)],
	] as const
}

export const PLUGIN_DETAIL_HOTKEYS = {
	saveCurrentConfig: 'Mod+S',
	saveAllConfig: 'Mod+Shift+S',
	restartPlugin: 'Mod+Alt+R',
} as const

export const PLUGIN_DETAIL_HOTKEY_LABELS = {
	saveCurrentConfig: formatForDisplay(PLUGIN_DETAIL_HOTKEYS.saveCurrentConfig),
	saveAllConfig: formatForDisplay(PLUGIN_DETAIL_HOTKEYS.saveAllConfig),
	restartPlugin: formatForDisplay(PLUGIN_DETAIL_HOTKEYS.restartPlugin),
}

export function pluginDetailShortcutItems(locale: Locale = baseLocale) {
	const options = { locale }
	return [
		[PLUGIN_DETAIL_HOTKEY_LABELS.saveCurrentConfig, m['keyboard.detailSaveCurrent']({}, options)],
		[PLUGIN_DETAIL_HOTKEY_LABELS.saveAllConfig, m['keyboard.detailSaveAll']({}, options)],
		[PLUGIN_DETAIL_HOTKEY_LABELS.restartPlugin, m['keyboard.detailRestart']({}, options)],
	] as const
}

export function logViewerShortcutItems(locale: Locale = baseLocale) {
	const options = { locale }
	return [
		['/', m['keyboard.logsFocusSearch']({}, options)],
		['Space', m['keyboard.logsToggleFollow']({}, options)],
		['Esc', m['keyboard.logsClearOrClose']({}, options)],
	] as const
}
