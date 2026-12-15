/**
 * Determines whether a document- or panel-scoped keyboard shortcut (such as `/` to focus search)
 * should fire for `scopeElement`.
 *
 * In a split-pane FlexLayout workspace, multiple visible tabs or border panels may register
 * window-level listeners simultaneously. If focus is currently inside another tab/panel scope
 * that does not contain `scopeElement`, this scope yields so keys do not steal focus across panes.
 */
export function isActiveHotkeyScope(
	scopeElement: HTMLElement | null,
	target: EventTarget | null,
): boolean {
	if (!scopeElement || scopeElement.getClientRects().length === 0) return false
	const activeNode =
		target instanceof Node && target !== document.body && target !== document.documentElement
			? target
			: document.activeElement instanceof Node
				? document.activeElement
				: null
	if (!activeNode || activeNode === document.body || activeNode === document.documentElement) {
		// No specific pane is focused: prefer an active FlexLayout tab if inside one, otherwise allow.
		const ownTab = scopeElement.closest('.flexlayout__tab')
		if (ownTab) {
			const parentSet = ownTab.closest('.flexlayout__tabset_selected')
			const anySelectedTabset = document.querySelector('.flexlayout__tabset_selected')
			if (anySelectedTabset && !parentSet) return false
		}
		return true
	}
	if (scopeElement.contains(activeNode)) return true
	// If focus is inside a different declared hotkey scope or a different FlexLayout tab/border, yield.
	const targetElement = activeNode instanceof HTMLElement ? activeNode : activeNode.parentElement
	if (!targetElement) return true
	const activeScope = targetElement.closest('[data-plx-hotkey-scope]')
	if (activeScope && activeScope !== scopeElement && !activeScope.contains(scopeElement)) {
		return false
	}
	const activePane = targetElement.closest(
		'.flexlayout__tab, .flexlayout__border_inner_tab_container',
	)
	const ownPane = scopeElement.closest('.flexlayout__tab, .flexlayout__border_inner_tab_container')
	if (activePane && ownPane && activePane !== ownPane) {
		return false
	}
	return true
}
