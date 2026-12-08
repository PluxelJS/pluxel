import { locales, m } from '#i18n'
import { Workbench, useWorkbenchState, type WorkbenchProps } from '@worksplit/react'
import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Menu,
	Modal,
	Popover,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Tooltip,
	useComputedColorScheme,
	useMantineColorScheme,
} from '@mantine/core'
import { openConfirmModal } from '@mantine/modals'
import { useHotkeys } from '@tanstack/react-hotkeys'
import {
	IconBell,
	IconCheck,
	IconCopyPlus,
	IconDots,
	IconLanguage,
	IconLayoutSidebarLeftExpand,
	IconLayoutSidebarRight,
	IconLayoutBottombar,
	IconSearch,
	IconX,
} from '@tabler/icons-react'
import { Actions, BorderNode, type ILayoutApi } from 'flexlayout-react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useOptionalRuntimeManagementClient } from '../../runtime'
import { ThemeCustomizer } from '../../theme'
import { useAppLocale } from '../frames/AppLocaleProvider'
import { useNotificationCenter } from '../notifications/NotificationCenterProvider'
import { useOptionalRuntimeMeta, useProduct } from '../product'
import { useWorkbenchNavigation } from './context'
import { ActivityRail } from './ActivityRail'
import { useWorkbenchTargetSnapshot } from '../../workbench/runtime'
import { useWorkspaceSession } from './workspaceContext'
import { WorkspaceNavigation, type WorkspaceCommand } from './WorkspaceNavigation'
import { useNativeMenus } from './nativeMenus'
import {
	WORKBENCH_HOTKEYS,
	WORKBENCH_HOTKEY_LABELS,
	catalogShortcutItems,
	logViewerShortcutItems,
	pluginDetailShortcutItems,
	workbenchShortcutItems,
} from './shortcuts'
import { DeploymentFileControl } from '../home/DeploymentFileControl'
import { HostExecutionPolicy } from '../home/HostExecutionPolicy'
import { RuntimeUpdateBanner } from './shell/RuntimeUpdateBanner'
import { WorkbenchUpdateStatus } from './shell/WorkbenchUpdateStatus'
import { resolveDocumentTabPresentation } from './tabPresentation'
import '@worksplit/react/style.css'
import 'flexlayout-react/style/light.css'
import './styles.scss'

const NARROW_VIEWPORT_MAX_WIDTH = 900

function isNarrowViewport() {
	if (typeof window === 'undefined') return false
	return (
		window.innerWidth <= NARROW_VIEWPORT_MAX_WIDTH ||
		window.matchMedia?.(`(max-width: ${NARROW_VIEWPORT_MAX_WIDTH}px)`).matches === true
	)
}

export function WorkbenchShell() {
	const session = useWorkspaceSession()
	const navigation = useWorkbenchNavigation()
	const product = useProduct()
	const runtimeMeta = useOptionalRuntimeMeta()
	const managementClient = useOptionalRuntimeManagementClient()
	const { locale, setLocale } = useAppLocale()
	const messageOptions = { locale }
	const duplicateTabLabel = m['workspace.duplicateTab']({}, messageOptions)
	const previewLabel = m['workspace.preview']({}, messageOptions)
	const unsavedLabel = m['workspace.unsaved']({}, messageOptions)
	const closeAllLabel = m['workspace.closeAll']({}, messageOptions)
	const closeActiveLabel = m['workspace.closeActive']({}, messageOptions)
	const maximizeLabel = m['layout.maximize']({}, messageOptions)
	const keyboardLabel = m['keyboard.label']({}, messageOptions)
	const root = useRef<HTMLDivElement>(null)
	const layoutRef = useRef<ILayoutApi>(null)
	const [searchOpen, setSearchOpen] = useState(false)
	const [policyOpen, setPolicyOpen] = useState(false)
	const [deploymentOpen, setDeploymentOpen] = useState(false)
	const showSearch = useCallback(() => {
		setSearchOpen(true)
	}, [])
	const [helpOpen, setHelpOpen] = useState(false)
	const [pending, setPending] = useState(false)
	const { setColorScheme } = useMantineColorScheme()
	const colorScheme = useComputedColorScheme('light', { getInitialValueInEffect: true })
	const menu = useNativeMenus(session, locale)
	const count = useWorkbenchState(session.workbench, () => session.workbench.getDocuments().length)
	const activeDocumentId = useWorkbenchState(session.workbench, (state) => state.activeDocumentId)
	const activeGroup = useWorkbenchState(
		session.workbench,
		() => session.workbench.getContext().activeContainerId,
	)
	const layoutRevision = useWorkbenchState(session.workbench, (state) => state.revision)
	const lifecycle = useWorkbenchState(session.workbench, (state) => state.lifecycle)
	const borders = useWorkbenchState(session.workbench, () =>
		session.workbench.getContainers().filter((container) => container.kind === 'border'),
	)
	const unifiedNavigation =
		(session.workbench.getContainers().find(({ id }) => id === 'border_left')?.tabIds.length ??
			0) <= 1
	const borderVisible = (side: string) => {
		const border = borders.find(({ id }) => id === `border_${side}`)?.node
		return border instanceof BorderNode && border.isShowing() && border.getSelected() >= 0
	}
	const isBorderOpen = useCallback(
		(side: 'left' | 'right' | 'bottom') => {
			const node = session.workbench.model.getNodeById(`border_${side}`)
			return node instanceof BorderNode && node.isShowing() && node.getSelected() >= 0
		},
		[session],
	)
	const collapseOppositeBorderIfNarrow = useCallback(
		async (side: 'left' | 'right') => {
			if (!isNarrowViewport()) return
			const opposite = side === 'left' ? 'right' : 'left'
			if (isBorderOpen(opposite)) {
				await session.toggleBorder(opposite)
			}
		},
		[isBorderOpen, session],
	)
	const toggleBorder = useCallback(
		(side: 'left' | 'right' | 'bottom') => {
			if (!session.panelAvailable(side)) return
			void (async () => {
				if ((side === 'left' || side === 'right') && !isBorderOpen(side)) {
					await collapseOppositeBorderIfNarrow(side)
				}
				await session.toggleBorder(side)
			})().catch((error: unknown) => session.report(error))
		},
		[collapseOppositeBorderIfNarrow, isBorderOpen, session],
	)
	const contentRevision = useSyncExternalStore(
		session.subscribeContentState,
		session.getContentRevision,
	)
	const owner = activeDocumentId ? session.documents.get(activeDocumentId)?.plugin : undefined
	const ownerSnapshot = useWorkbenchTargetSnapshot(owner ?? null)
	useEffect(() => {
		if (lifecycle !== 'running') return
		void session
			.syncWorkspacePanels(ownerSnapshot.layout?.entries ?? [])
			.catch((error: unknown) => session.report(error))
	}, [activeDocumentId, contentRevision, ownerSnapshot.layout, layoutRevision, lifecycle, session])
	const storageError = useSyncExternalStore(session.storage.subscribe, session.storage.getSnapshot)
	useEffect(() => {
		layoutRef.current?.redraw()
	}, [contentRevision, locale])

	const showNavigation = useCallback(() => {
		void session
			.showTool()
			.then(() => {
				if (session.activeWorkspace() !== 'plugins') navigation.navigate('/plugins')
				return undefined
			})
			.catch((error: unknown) => session.report(error))
	}, [navigation, session])
	const togglePluginsNavigation = useCallback(() => {
		if (session.activeWorkspace() !== 'plugins') {
			navigation.navigate('/plugins')
			void (async () => {
				await collapseOppositeBorderIfNarrow('left')
				const result = await session.workbench.dispatch(
					Actions.updateNodeAttributes('border_left', { selected: 0 }),
				)
				session.check(result)
			})().catch((error: unknown) => session.report(error))
			return
		}
		if (session.isToolVisible('navigation')) {
			void session.toggleBorder('left').catch((error: unknown) => session.report(error))
			return
		}
		void (async () => {
			await collapseOppositeBorderIfNarrow('left')
			await session.showTool()
		})().catch((error: unknown) => session.report(error))
	}, [collapseOppositeBorderIfNarrow, navigation, session])
	const closeActive = useCallback(() => {
		const id = session.workbench.getActiveDocument()?.id
		if (id)
			void session.workbench
				.close(id)
				.then((result) => {
					session.check(result)
					return result
				})
				.catch((error: unknown) => session.report(error))
	}, [session])
	const cycle = useCallback(
		(delta: number) => {
			const documents = new Set(session.workbench.getDocuments().map(({ id }) => id))
			const ids = session.workbench
				.getContainers()
				.flatMap(({ tabIds }) => tabIds)
				.filter((id) => documents.has(id))
			if (ids.length === 0) return
			const index = ids.indexOf(session.workbench.getActiveDocument()?.id ?? '')
			void session.workbench
				.activate(ids[(index + delta + ids.length) % ids.length]!)
				.then((result) => session.check(result))
		},
		[session],
	)
	const maximize = useCallback(() => {
		const group = session.workbench.getContext().activeContainerId
		if (!group || group.startsWith('border_')) return
		void session.workbench
			.dispatch(Actions.maximizeToggle(group))
			.then((result) => {
				session.check(result)
				return result
			})
			.catch((error: unknown) => session.report(error))
	}, [session])
	useHotkeys(
		[
			{
				hotkey: WORKBENCH_HOTKEYS.commandPalette,
				callback: showSearch,
				options: { target: document, ignoreInputs: false },
			},
			{
				hotkey: WORKBENCH_HOTKEYS.focusSearch,
				callback: showSearch,
				options: { target: document, ignoreInputs: false },
			},
			{ hotkey: WORKBENCH_HOTKEYS.showNavigation, callback: () => toggleBorder('left') },
			{ hotkey: WORKBENCH_HOTKEYS.toggleBottomPanel, callback: () => toggleBorder('bottom') },
			{ hotkey: WORKBENCH_HOTKEYS.closeActiveTab, callback: closeActive },
			{ hotkey: WORKBENCH_HOTKEYS.prevTab, callback: () => cycle(-1) },
			{ hotkey: WORKBENCH_HOTKEYS.nextTab, callback: () => cycle(1) },
			{ hotkey: WORKBENCH_HOTKEYS.maximize, callback: maximize },
		],
		{
			target: document,
			ignoreInputs: true,
			preventDefault: true,
			enabled: !searchOpen && !helpOpen && !pending,
		},
	)
	const native = useMemo(
		() => ({
			...menu.native,
			onRenderTab: (
				node: Parameters<NonNullable<NonNullable<WorkbenchProps['native']>['onRenderTab']>>[0],
				values: Parameters<NonNullable<NonNullable<WorkbenchProps['native']>['onRenderTab']>>[1],
			) => {
				const document = session.workbench.getDocument(node.getId())
				const presentation = resolveDocumentTabPresentation(
					node.getId(),
					document?.href,
					node.getName(),
					session.basepath,
					locale,
				)
				values.leading = presentation.icon
				if (document && node.getId() === activeDocumentId)
					values.buttons.push(
						<ActionIcon
							key="new-document"
							className="plx-workspace__after-tab"
							size="xs"
							variant="subtle"
							aria-label={duplicateTabLabel}
							title={duplicateTabLabel}
							onPointerDown={(event) => event.stopPropagation()}
							onMouseDown={(event) => event.stopPropagation()}
							onClick={(event) => {
								event.stopPropagation()
								navigation.openTab({
									path: document.href,
									title: document.title,
									afterDocumentId: document.id,
								})
							}}
						>
							<IconCopyPlus size={14} />
						</ActionIcon>,
					)
				const dirty = session.documents.get(node.getId())?.isDirty()
				values.content = (
					<span className="plx-workspace__tab-label" title={document?.href}>
						<span>{presentation.title}</span>
						{document?.preview && (
							<span className="plx-workspace__tab-preview">{previewLabel}</span>
						)}
						{dirty && (
							<span
								className="plx-workspace__tab-dirty"
								role="status"
								aria-label={unsavedLabel}
								title={unsavedLabel}
							>
								●
							</span>
						)}
					</span>
				)
			},
		}),
		[
			menu.native,
			session,
			activeDocumentId,
			navigation,
			duplicateTabLabel,
			previewLabel,
			unsavedLabel,
			locale,
		],
	)
	const closeDocuments = () =>
		openConfirmModal({
			title: closeAllLabel,
			children: m['workspace.closeAllDescription']({}, messageOptions),
			labels: { confirm: closeAllLabel, cancel: m['workspace.keepWorkspace']({}, messageOptions) },
			confirmProps: { color: 'red' },
			onConfirm: () => {
				setPending(true)
				void session
					.closeDocuments()
					.catch((error: unknown) => session.report(error))
					.finally(() => setPending(false))
			},
		})
	const resetLayout = () => {
		setPending(true)
		void session
			.resetLayout()
			.catch((error: unknown) => session.report(error))
			.finally(() => setPending(false))
	}
	const sideLabels = {
		left: m['layout.left']({}, messageOptions),
		right: m['layout.right']({}, messageOptions),
		bottom: m['layout.bottom']({}, messageOptions),
	}
	const layoutLabel = m['layout.label']({}, messageOptions)
	const layoutActionLabel = (side: keyof typeof sideLabels) => {
		const input = { panel: sideLabels[side] }
		return borderVisible(side)
			? m['layout.hide'](input, messageOptions)
			: m['layout.show'](input, messageOptions)
	}
	const layoutTooltipLabel = (side: keyof typeof sideLabels) => {
		if (!session.panelAvailable(side)) {
			if (side === 'left') return m['layout.leftUnavailableHint']({}, messageOptions)
			if (side === 'right') return m['layout.rightUnavailableHint']({}, messageOptions)
		}
		return layoutActionLabel(side)
	}
	const commands: WorkspaceCommand[] = [
		...(['left', 'right', 'bottom'] as const).map((side): WorkspaceCommand => ({
			id: `toggle-${side}`,
			label: layoutActionLabel(side),
			description: layoutLabel,
			keywords: 'panel sidebar 面板 侧栏',
			shortcut:
				side === 'left'
					? WORKBENCH_HOTKEY_LABELS.showNavigation
					: side === 'bottom'
						? WORKBENCH_HOTKEY_LABELS.toggleBottomPanel
						: undefined,
			disabled: !session.panelAvailable(side),
			run: () => toggleBorder(side),
		})),
		{
			id: 'close-active',
			label: closeActiveLabel,
			description: m['workspace.document']({}, messageOptions),
			keywords: 'close tab 标签',
			shortcut: WORKBENCH_HOTKEY_LABELS.closeActiveTab,
			disabled: !count || pending,
			run: closeActive,
		},
		{
			id: 'maximize',
			label: maximizeLabel,
			description: layoutLabel,
			keywords: 'maximize 全屏',
			shortcut: WORKBENCH_HOTKEY_LABELS.maximize,
			disabled: !activeGroup || activeGroup.startsWith('border_'),
			run: maximize,
		},
		{
			id: 'close-all',
			label: closeAllLabel,
			description: m['workspace.closeAllHint']({}, messageOptions),
			keywords: 'close all tabs 标签',
			disabled: !count || pending,
			run: closeDocuments,
		},
		{
			id: 'reset-layout',
			label: m['layout.reset']({}, messageOptions),
			description: m['layout.resetHint']({}, messageOptions),
			keywords: 'reset layout 重置',
			disabled: pending,
			run: resetLayout,
		},
		{
			id: 'color-scheme',
			label:
				colorScheme === 'dark'
					? m['appearance.light']({}, messageOptions)
					: m['appearance.dark']({}, messageOptions),
			description: m['appearance.label']({}, messageOptions),
			keywords: 'theme dark light 主题 明暗',
			run: () => setColorScheme(colorScheme === 'dark' ? 'light' : 'dark'),
		},
		{
			id: 'switch-language',
			label: m['common.switchLanguage']({}, messageOptions),
			description: m['common.switchLanguageDesc']({}, messageOptions),
			keywords: 'language locale i18n english chinese 语言 英文 中文',
			run: () => setLocale(locale === 'en' ? 'zh-CN' : 'en'),
		},
		{
			id: 'open-logs',
			label: m['nav.cmdOpenErrorLogs']({}, messageOptions),
			description: m['nav.cmdOpenErrorLogsDesc']({}, messageOptions),
			keywords: 'logs error warn debug 日志 错误 警告',
			run: () => navigation.navigate('/logs?level=problems'),
		},
		{
			id: 'open-attention-plugins',
			label: m['nav.showFailingPlugins']({}, { locale }),
			description: m['nav.filterPluginDirectoryToPlugins']({}, { locale }),
			keywords: 'plugins error broken attention failed 插件 异常 故障',
			run: () => navigation.navigate('/plugins?filter=attention'),
		},
		{
			id: 'open-security',
			label: m['workspace.security']({}, messageOptions),
			description: m['nav.pages.securityDesc']({}, messageOptions),
			keywords: 'security auth access policy 安全 认证 访问 策略',
			run: () => navigation.navigate('/security'),
		},
		{
			id: 'open-apps',
			label: m['nav.openApplications']({}, { locale }),
			description: m['nav.launchPluginAppsAndManage']({}, { locale }),
			keywords: 'apps applications pin shortcut 应用 固定 入口',
			run: () => navigation.navigate('/apps'),
		},
		...(managementClient && runtimeMeta?.protocol?.capabilities?.includes('host.deployment')
			? [
					{
						id: 'open-deployment',
						label: m['home.deploymentModalTitle']({}, messageOptions),
						description: m['home.deploymentButton']({}, messageOptions),
						keywords: 'deployment config yaml reload 部署 文件 变更',
						run: () => setDeploymentOpen(true),
					} satisfies WorkspaceCommand,
				]
			: []),
		...(managementClient && runtimeMeta?.protocol?.capabilities?.includes('host.policy')
			? [
					{
						id: 'open-host-policy',
						label: m['home.policyModalTitle']({}, messageOptions),
						description: m['home.policyButton']({}, messageOptions),
						keywords: 'host execution policy timeout concurrency 宿主 参数 并发 超时',
						run: () => setPolicyOpen(true),
					} satisfies WorkspaceCommand,
				]
			: []),
		{
			id: 'open-graph',
			label: m['nav.cmdOpenGraph']({}, messageOptions),
			description: m['nav.cmdOpenGraphDesc']({}, messageOptions),
			keywords: 'dependency graph topology 依赖图 拓扑',
			run: () => navigation.navigate('/plugin-graph'),
		},
		{
			id: 'open-outbound-http',
			label: m['nav.cmdOpenOutboundHttp']({}, messageOptions),
			description: m['nav.cmdOpenOutboundHttpDesc']({}, messageOptions),
			keywords: 'outbound http network proxy 出站 联网 代理',
			run: () => navigation.navigate('/outbound-http'),
		},
		{
			id: 'shortcuts',
			label: keyboardLabel,
			description: m['keyboard.help']({}, messageOptions),
			keywords: 'keyboard shortcuts 快捷键',
			run: () => setHelpOpen(true),
		},
	]
	return (
		<div
			className={`plx-workspace${unifiedNavigation ? ' plx-workspace--unified-navigation' : ''}`}
			ref={root}
			tabIndex={-1}
		>
			<header className="plx-workspace__toolbar">
				<Group gap="sm" wrap="nowrap" className="plx-workspace__primary">
					<Text fw={650} size="sm" className="plx-workspace__brand" truncate="end">
						{product?.displayName ?? 'Pluxel'}
					</Text>
					<Button
						variant="default"
						size="compact-sm"
						leftSection={<IconSearch size={15} />}
						onClick={showSearch}
						aria-label={m['palette.open']({}, messageOptions)}
						className="plx-workspace__search-button"
					>
						<span className="plx-workspace__search-label">
							{m['palette.prompt']({}, messageOptions)}{' '}
							<kbd>{WORKBENCH_HOTKEY_LABELS.commandPalette}</kbd>
						</span>
					</Button>
					<Menu position="bottom-start" shadow="md" width={265}>
						<Menu.Target>
							<Button
								size="compact-sm"
								variant="subtle"
								color="gray"
								rightSection={<IconDots size={16} />}
								disabled={pending}
								className="plx-workspace__workspace-menu"
							>
								{m['workspace.title']({}, messageOptions)}
							</Button>
						</Menu.Target>
						<Menu.Dropdown>
							<Menu.Label>{m['workspace.documentCount']({ count }, messageOptions)}</Menu.Label>
							<Menu.Item onClick={showNavigation}>
								{m['workspace.showPlugins']({}, messageOptions)}
							</Menu.Item>
							<Menu.Item onClick={() => navigation.navigate('/apps')}>
								{m['workspace.showApps']({}, messageOptions)}
							</Menu.Item>
							<Menu.Item
								disabled={!count}
								onClick={closeActive}
								rightSection={<kbd>{WORKBENCH_HOTKEY_LABELS.closeActiveTab}</kbd>}
							>
								{closeActiveLabel}
							</Menu.Item>
							<Menu.Item
								disabled={!activeGroup || activeGroup.startsWith('border_')}
								onClick={maximize}
							>
								{maximizeLabel}
							</Menu.Item>
							<Menu.Item onClick={() => setHelpOpen(true)}>{keyboardLabel}</Menu.Item>
							<Menu.Divider />
							<Menu.Item color="red" disabled={!count} onClick={closeDocuments}>
								{m['workspace.closeAllMenu']({}, messageOptions)}
							</Menu.Item>
							<Menu.Item onClick={resetLayout}>
								{m['layout.resetMenu']({}, messageOptions)}
							</Menu.Item>
						</Menu.Dropdown>
					</Menu>
				</Group>
				<Group
					gap="xs"
					wrap="nowrap"
					className="plx-workspace__layout-controls"
					aria-label={m['layout.controls']({}, messageOptions)}
				>
					{(
						[
							['left', IconLayoutSidebarLeftExpand],
							['right', IconLayoutSidebarRight],
							['bottom', IconLayoutBottombar],
						] as const
					).map(([side, Icon]) => {
						const available = session.panelAvailable(side)
						return (
							<Tooltip key={side} label={layoutTooltipLabel(side)}>
								<span style={{ display: 'inline-flex' }}>
									<ActionIcon
										size="sm"
										variant={borderVisible(side) ? 'light' : 'subtle'}
										color={borderVisible(side) ? 'brand' : 'gray'}
										aria-label={sideLabels[side]}
										aria-pressed={borderVisible(side)}
										disabled={!available}
										onClick={() => toggleBorder(side)}
									>
										<Icon size={17} />
									</ActionIcon>
								</span>
							</Tooltip>
						)
					})}
				</Group>
				<Group gap="xs" wrap="nowrap" ml="auto" className="plx-workspace__utilities">
					<WorkbenchUpdateStatus
						onOpenPolicy={() => setPolicyOpen(true)}
						onOpenDeployment={() => setDeploymentOpen(true)}
					/>
					<NotificationHistory />
					<LanguageSwitch />
					<ThemeCustomizer compact />
				</Group>
			</header>
			<RuntimeUpdateBanner />
			{storageError && (
				<Alert
					color="yellow"
					title={m['workspace.storageError']({}, messageOptions)}
					className="plx-workspace__storage-error"
				>
					<Group gap="sm" align="start">
						<Text size="xs" style={{ flex: 1 }}>
							{storageError}
						</Text>
						<Button
							variant="light"
							color="yellow"
							size="compact-xs"
							onClick={() => session.storage.retry()}
						>
							{m['workspace.retrySave']({}, messageOptions)}
						</Button>
					</Group>
				</Alert>
			)}
			<div className="plx-workspace__body">
				<ActivityRail onShowPlugins={togglePluginsNavigation} />
				<Workbench
					className="plx-workspace__layout"
					instance={session.workbench}
					menus={menu.menus}
					native={native}
					layoutRef={layoutRef}
					empty={
						<Stack gap="xs" align="center">
							<Text c="dimmed" size="sm">
								{m['workspace.empty']({}, messageOptions)}
							</Text>
							<Button variant="light" size="xs" onClick={showSearch}>
								{m['workspace.findEntry']({}, messageOptions)}
							</Button>
						</Stack>
					}
				/>
			</div>
			{managementClient && runtimeMeta?.protocol?.capabilities?.includes('host.policy') ? (
				<HostExecutionPolicy trigger="none" opened={policyOpen} onOpenChange={setPolicyOpen} />
			) : null}
			{managementClient && runtimeMeta?.protocol?.capabilities?.includes('host.deployment') ? (
				<DeploymentFileControl
					trigger="none"
					opened={deploymentOpen}
					onOpenChange={setDeploymentOpen}
				/>
			) : null}
			<Modal
				opened={searchOpen}
				onClose={() => setSearchOpen(false)}
				title={m['palette.title']({}, messageOptions)}
				size="lg"
				centered
				transitionProps={{ duration: 0 }}
			>
				<div className="plx-workspace__search">
					<WorkspaceNavigation
						commands={commands}
						autofocus
						onChosen={() => setSearchOpen(false)}
						onShowNavigation={showNavigation}
					/>
				</div>
			</Modal>
			<Modal
				opened={helpOpen}
				onClose={() => setHelpOpen(false)}
				title={m['keyboard.title']({}, messageOptions)}
				size="lg"
				centered
			>
				<ScrollArea.Autosize mah="70dvh" type="auto">
					<Stack gap="md">
						{(
							[
								[
									'workbench',
									m['keyboard.sectionWorkbench']({}, messageOptions),
									'gray',
									workbenchShortcutItems(locale),
								],
								[
									'catalog',
									m['keyboard.sectionCatalog']({}, messageOptions),
									'blue',
									catalogShortcutItems(locale),
								],
								[
									'detail',
									m['keyboard.sectionDetail']({}, messageOptions),
									'teal',
									pluginDetailShortcutItems(locale),
								],
								[
									'logs',
									m['keyboard.sectionLogs']({}, messageOptions),
									'grape',
									logViewerShortcutItems(locale),
								],
							] as const
						).map(([sectionId, title, color, items]) => (
							<Stack key={sectionId} gap="xs">
								<Text fw={700} size="sm">
									{title}
								</Text>
								{items.map(([key, description]) => (
									<Group key={`${sectionId}:${key}`} wrap="nowrap" align="start">
										<Badge variant="light" color={color} miw={140} style={{ flexShrink: 0 }}>
											{key}
										</Badge>
										<Text size="sm">{description}</Text>
									</Group>
								))}
							</Stack>
						))}
						<Text c="dimmed" size="xs">
							{m['keyboard.note']({}, messageOptions)}
						</Text>
					</Stack>
				</ScrollArea.Autosize>
			</Modal>
		</div>
	)
}

function LanguageSwitch() {
	const { locale, setLocale } = useAppLocale()
	const opts = { locale }
	if (locales.length <= 2) {
		const nextLocale = locales.find((candidate) => candidate !== locale) ?? locale
		const nextName = m['language.name']({}, { locale: nextLocale })
		const tooltip = m['nav.switchTo']({ nextName }, { locale })
		return (
			<Tooltip label={tooltip} openDelay={300}>
				<Button
					variant="subtle"
					color="gray"
					size="compact-xs"
					className="plx-workspace__language-button"
					leftSection={<IconLanguage size={15} stroke={1.8} aria-hidden />}
					aria-label={m['common.switchLanguage']({}, opts)}
					onClick={() => setLocale(nextLocale)}
				>
					{m['nav.en']({}, { locale })}
				</Button>
			</Tooltip>
		)
	}
	return (
		<Menu position="bottom-end" shadow="md" width={160}>
			<Tooltip label={m['language.label']({}, opts)} openDelay={300}>
				<Menu.Target>
					<ActionIcon
						variant="subtle"
						color="gray"
						size="sm"
						aria-label={m['language.label']({}, opts)}
					>
						<IconLanguage size={16} stroke={1.8} />
					</ActionIcon>
				</Menu.Target>
			</Tooltip>
			<Menu.Dropdown>
				<Menu.Label>{m['language.label']({}, opts)}</Menu.Label>
				{locales.map((choice) => (
					<Menu.Item
						key={choice}
						rightSection={choice === locale ? <IconCheck size={13} /> : null}
						onClick={() => setLocale(choice)}
					>
						<span lang={choice}>{m['language.name']({}, { locale: choice })}</span>
					</Menu.Item>
				))}
			</Menu.Dropdown>
		</Menu>
	)
}

function notificationTone(color?: string): 'error' | 'warning' | 'success' | 'info' {
	if (!color) return 'info'
	const normalized = color.toLowerCase()
	if (normalized === 'red' || normalized === 'pink') return 'error'
	if (normalized === 'yellow' || normalized === 'orange') return 'warning'
	if (normalized === 'green' || normalized === 'teal') return 'success'
	return 'info'
}

function NotificationHistory() {
	const center = useNotificationCenter()
	const navigation = useWorkbenchNavigation()
	const { locale } = useAppLocale()
	const options = { locale }
	const unreadLabel = m['notifications.unread']({ count: center.unread }, options)
	const [opened, setOpened] = useState(false)
	const [filter, setFilter] = useState<'all' | 'problems'>('all')
	const problemItems = useMemo(
		() =>
			center.items.filter((item) => {
				const tone = notificationTone(item.color)
				return tone === 'error' || tone === 'warning'
			}),
		[center.items],
	)
	const visibleItems = filter === 'problems' ? problemItems : center.items
	return (
		<Popover opened={opened} onChange={setOpened} position="bottom-end" width={376} shadow="md">
			<Tooltip label={unreadLabel} openDelay={300} disabled={opened}>
				<Popover.Target>
					<ActionIcon
						className="plx-workspace__notifications-button"
						variant="subtle"
						color="gray"
						size="sm"
						aria-label={unreadLabel}
						onClick={() => {
							setOpened((value) => !value)
							center.markAllRead()
						}}
					>
						<IconBell size={17} aria-hidden="true" />
						{center.unread > 0 && (
							<span className="plx-workspace__notifications-badge" aria-hidden="true">
								{center.unread > 99 ? '99+' : center.unread}
							</span>
						)}
					</ActionIcon>
				</Popover.Target>
			</Tooltip>
			<Popover.Dropdown style={{ maxWidth: 'calc(100vw - 16px)' }}>
				<Stack gap="sm">
					<Group justify="space-between">
						<Text fw={600} size="sm">
							{m['notifications.history']({}, options)}
						</Text>
						<Button
							size="compact-xs"
							variant="subtle"
							disabled={center.items.length === 0}
							onClick={center.clear}
						>
							{m['notifications.clear']({}, options)}
						</Button>
					</Group>
					{problemItems.length > 0 && (
						<SegmentedControl
							size="xs"
							fullWidth
							value={filter}
							onChange={(value) => setFilter(value as 'all' | 'problems')}
							data={[
								{
									value: 'all',
									label: `${m['common.all']({}, options)} (${center.items.length})`,
								},
								{
									value: 'problems',
									label: `${m['nav.warningsErrors']({}, { locale })} (${problemItems.length})`,
								},
							]}
						/>
					)}
					<ScrollArea.Autosize mah={340} type="auto">
						<Stack gap={6}>
							{visibleItems.length > 0 ? (
								visibleItems.map((item) => {
									const tone = notificationTone(item.color)
									const action = item.action
									return (
										<div key={item.id} className="plx-workspace__notification" data-tone={tone}>
											<Group justify="space-between" gap="xs" wrap="nowrap">
												<Group gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
													<span className="plx-workspace__notification-dot" data-tone={tone} />
													<Text size="xs" fw={650} truncate>
														{item.title ?? m['notifications.fallbackTitle']({}, options)}
													</Text>
												</Group>
												<Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
													{new Date(item.createdAt).toLocaleTimeString(locale)}
												</Text>
											</Group>
											{item.message ? (
												<Text
													size="xs"
													c="dimmed"
													mt={3}
													style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
												>
													{item.message}
												</Text>
											) : null}
											{action?.href ? (
												<Group justify="flex-end" mt={6}>
													<Button
														size="compact-xs"
														variant="light"
														onClick={() => {
															navigation.navigate(action.href)
															setOpened(false)
														}}
													>
														{action.label || m['notifications.openTarget']({}, options)}
													</Button>
												</Group>
											) : null}
										</div>
									)
								})
							) : (
								<Text c="dimmed" size="sm">
									{m['notifications.empty']({}, options)}
								</Text>
							)}
						</Stack>
					</ScrollArea.Autosize>
					<Button
						variant="subtle"
						size="compact-xs"
						leftSection={<IconX size={13} />}
						onClick={() => setOpened(false)}
					>
						{m['actions.close']({}, options)}
					</Button>
				</Stack>
			</Popover.Dropdown>
		</Popover>
	)
}
