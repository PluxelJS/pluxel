import {
	ActionIcon,
	Badge,
	Button,
	Group,
	Paper,
	ScrollArea,
	SimpleGrid,
	Stack,
	Text,
	Title,
	Tooltip,
} from '@mantine/core'
import {
	IconArrowRight,
	IconCircleCheck,
	IconPlayerPlay,
	IconRotateClockwise,
	IconSearch,
	IconTerminal2,
} from '@tabler/icons-react'
import { pluginNodeIndexKey } from '@pluxel/core'
import { QueryClientContext } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useContext, useEffect, useMemo, useState } from 'react'
import { EmptyState } from '../../../components'
import { runtimeErrorMessage, useOptionalRuntimeManagementClient } from '../../../runtime'
import { buildPluginLogsHref } from '../../../workbench/paths'
import {
	dispatchPluginCatalogFilter,
	dispatchPluginCatalogSearch,
	isPluginCatalogFilterPreset,
	type PluginCatalogFilterPreset,
} from '../../constants'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { notifyAndRecord } from '../../notifications/notifyBridge'
import { usePluginOverview, type PluginStatusEntry } from '../../plugins/pluginOverview'
import { isBlockingAttention, pluginAttention } from '../../plugins/pluginOverviewModel'
import {
	applyPluginLifecycleCommand,
	applyPluginLifecycleCommands,
} from '../../plugins/pluginStatusActions'
import { useOptionalWorkspaceNavigation } from '../../workbench/context'
import { useDocumentWorkspace } from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import { RouterLinkAdapter } from '../RouterLinkAdapter'

type PluginsIndexSearch = {
	filter?: PluginCatalogFilterPreset
}

function validatePluginsIndexSearch(search: Record<string, unknown>): PluginsIndexSearch {
	return isPluginCatalogFilterPreset(search.filter) ? { filter: search.filter } : {}
}

function PluginsIndexRoute() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const { filter } = Route.useSearch()
	const session = useOptionalWorkspaceSession()
	const management = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	useDocumentWorkspace('plugins')

	useEffect(() => {
		if (!filter) return
		dispatchPluginCatalogFilter(filter)
		if (session) {
			void session.showTool().catch(() => {})
		}
	}, [filter, session])

	if (!management || !queryClient) {
		return (
			<EmptyState
				title={isEn ? 'Select a plugin' : '选择插件'}
				description={
					isEn
						? 'Open a plugin from the left directory to configure it. Supports grouping, drag reordering, multi-select, and status filters.'
						: '从左侧目录打开插件配置。目录支持分组、拖拽排序和多选；运行状态作为筛选条件保留。'
				}
				minHeight="100%"
			/>
		)
	}

	return <PluginsOverviewContent />
}

function PluginsOverviewContent() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const session = useOptionalWorkspaceSession()
	const navigation = useOptionalWorkspaceNavigation()
	const management = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	const overview = usePluginOverview()
	const [busyRoute, setBusyRoute] = useState<string | null>(null)
	const [batchBusy, setBatchBusy] = useState(false)

	const statuses = useMemo(
		() => overview.overview?.status.statuses ?? [],
		[overview.overview?.status.statuses],
	)
	const sections = useMemo(() => overview.overview?.sections ?? [], [overview.overview?.sections])
	const summary = overview.overview?.status.summary

	const blocking = useMemo(() => {
		const list: Array<{
			plugin: PluginStatusEntry
			label: string
			message: string | null
			tone: string
		}> = []
		for (const plugin of statuses) {
			const att = pluginAttention(plugin, locale)
			if (isBlockingAttention(att) && att) {
				list.push({ plugin, label: att.label, message: att.message, tone: att.tone })
			}
		}
		return list
	}, [locale, statuses])

	const autoStartStopped = useMemo(
		() =>
			statuses.filter(
				(p) => p.autoStart && p.availability === 'available' && p.lifecycleState === 'stopped',
			),
		[statuses],
	)

	const statusByKey = useMemo(
		() => new Map(statuses.map((entry) => [pluginNodeIndexKey(entry.address), entry])),
		[statuses],
	)

	const ungroupedPlugins = useMemo(() => {
		const groupedKeys = new Set<string>()
		for (const section of sections) {
			for (const address of section.nodes) groupedKeys.add(pluginNodeIndexKey(address))
		}
		return statuses.filter((entry) => !groupedKeys.has(pluginNodeIndexKey(entry.address)))
	}, [sections, statuses])

	const startAllAutoStart = async () => {
		if (!management || !queryClient || autoStartStopped.length === 0) return
		setBatchBusy(true)
		try {
			await applyPluginLifecycleCommands(
				management,
				queryClient,
				autoStartStopped.map((p) => ({ address: p.address, command: 'start' as const })),
			)
			notifyAndRecord({
				title: isEn ? 'Start triggered' : '已触发启动',
				message: isEn
					? `Requested start for ${autoStartStopped.length} auto-start plugins.`
					: `已请求启动 ${autoStartStopped.length} 个自启插件。`,
				color: 'teal',
			})
		} catch (error: unknown) {
			notifyAndRecord({
				title: isEn ? 'Operation failed' : '操作失败',
				message: runtimeErrorMessage(error),
				color: 'red',
			})
		} finally {
			setBatchBusy(false)
		}
	}

	const runOne = async (plugin: PluginStatusEntry) => {
		if (!management || !queryClient) return
		setBusyRoute(plugin.route)
		try {
			const command = plugin.lifecycleState === 'running' ? 'restart' : 'start'
			await applyPluginLifecycleCommand(management, queryClient, plugin.address, command)
			notifyAndRecord({
				title: plugin.label,
				message:
					command === 'restart'
						? isEn
							? 'Restart requested.'
							: '已请求重启。'
						: isEn
							? 'Start requested.'
							: '已请求启动。',
				color: 'teal',
			})
		} catch (error: unknown) {
			notifyAndRecord({
				title: plugin.label,
				message: runtimeErrorMessage(error),
				color: 'red',
			})
		} finally {
			setBusyRoute(null)
		}
	}

	const applySearchTip = (prefix: string) => {
		dispatchPluginCatalogSearch(prefix)
		if (session) void session.showTool().catch(() => {})
	}

	if (!overview.hasSnapshot || statuses.length === 0) {
		return (
			<EmptyState
				title={isEn ? 'Select a plugin' : '选择插件'}
				description={
					isEn
						? 'Open a plugin from the left directory to configure it. Supports grouping, drag reordering, multi-select, and status filters.'
						: '从左侧目录打开插件配置。目录支持分组、拖拽排序和多选；运行状态作为筛选条件保留。'
				}
				minHeight="100%"
			/>
		)
	}

	return (
		<ScrollArea h="100%" type="auto">
			<Stack gap="md" p="lg" maw={980} mx="auto">
				<Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
					<div>
						<Title order={2} size="h3">
							{isEn ? 'Plugin Operations Overview' : '插件总览'}
						</Title>
						<Text size="xs" c="dimmed" mt={2}>
							{isEn
								? 'Pick any plugin from the directory or jump directly to a group or failing plugin below.'
								: '从左侧目录打开任意插件配置，或直接从下方处理故障插件与按分组定位。'}
						</Text>
					</div>
					<Group gap="xs" wrap="wrap">
						<Badge variant="light" color="gray" size="sm">
							{isEn
								? `${summary?.total ?? statuses.length} total`
								: `共 ${summary?.total ?? statuses.length} 个`}
						</Badge>
						<Badge variant="light" color="teal" size="sm">
							{isEn ? `${summary?.running ?? 0} running` : `运行中 ${summary?.running ?? 0}`}
						</Badge>
						<Badge variant="light" color={blocking.length > 0 ? 'red' : 'gray'} size="sm">
							{isEn ? `${blocking.length} attention` : `异常/待启 ${blocking.length}`}
						</Badge>
						{management && autoStartStopped.length > 0 && (
							<Button
								size="compact-xs"
								variant="light"
								color="teal"
								loading={batchBusy}
								leftSection={<IconPlayerPlay size={12} />}
								onClick={() => void startAllAutoStart()}
							>
								{isEn
									? `Start auto-start (${autoStartStopped.length})`
									: `启动自启未运行 (${autoStartStopped.length})`}
							</Button>
						)}
					</Group>
				</Group>

				<Paper withBorder p="md" radius="md">
					<Stack gap="xs">
						<Group justify="space-between" gap="xs">
							<Text fw={700} size="sm">
								{isEn ? 'Needs Attention' : '当前需要处理的插件'}
							</Text>
							{blocking.length > 0 && (
								<Button
									size="compact-xs"
									variant="subtle"
									onClick={() => {
										dispatchPluginCatalogFilter('attention')
										if (session) void session.showTool().catch(() => {})
									}}
								>
									{isEn ? 'Filter directory' : '在左侧仅看异常'}
								</Button>
							)}
						</Group>
						{blocking.length === 0 ? (
							<Group gap="xs" c="teal">
								<IconCircleCheck size={16} aria-hidden />
								<Text size="sm">
									{isEn
										? 'All plugins match their desired runtime state.'
										: '所有插件运行状态均与期望一致。'}
								</Text>
							</Group>
						) : (
							<Stack gap={4}>
								{blocking.map(({ plugin, label, message, tone }) => (
									<Group
										key={plugin.route}
										justify="space-between"
										gap="xs"
										px={10}
										py={6}
										wrap="nowrap"
										style={{
											borderRadius: 6,
											border: '1px solid var(--plx-border)',
											background: 'var(--plx-raised)',
										}}
									>
										<RouterLinkAdapter
											to={`/plugins/${plugin.route}`}
											style={{
												display: 'flex',
												alignItems: 'center',
												gap: 8,
												flex: 1,
												minWidth: 0,
												color: 'inherit',
												textDecoration: 'none',
											}}
										>
											<Text size="xs" fw={650} truncate style={{ maxWidth: 200 }}>
												{plugin.label}
											</Text>
											<Badge
												size="xs"
												variant="light"
												color={tone === 'error' ? 'red' : 'yellow'}
												style={{ flexShrink: 0 }}
											>
												{label}
											</Badge>
											{message && (
												<Text size="xs" c="dimmed" truncate style={{ flex: 1, minWidth: 0 }}>
													{message}
												</Text>
											)}
										</RouterLinkAdapter>
										<Group gap={4} wrap="nowrap" style={{ flexShrink: 0 }}>
											{management && plugin.availability === 'available' && (
												<Tooltip
													label={
														plugin.lifecycleState === 'running'
															? isEn
																? 'Restart'
																: '重启'
															: isEn
																? 'Start'
																: '启动'
													}
												>
													<ActionIcon
														size="xs"
														variant="subtle"
														color="teal"
														loading={busyRoute === plugin.route}
														aria-label={`${plugin.label}: ${plugin.lifecycleState === 'running' ? 'restart' : 'start'}`}
														onClick={() => void runOne(plugin)}
													>
														{plugin.lifecycleState === 'running' ? (
															<IconRotateClockwise size={13} />
														) : (
															<IconPlayerPlay size={13} />
														)}
													</ActionIcon>
												</Tooltip>
											)}
											{navigation && (
												<Tooltip label={isEn ? 'Open logs' : '查看日志'}>
													<ActionIcon
														size="xs"
														variant="subtle"
														color="gray"
														aria-label={`${plugin.label}: logs`}
														onClick={() =>
															navigation.openTab({
																path: `${buildPluginLogsHref(plugin.address)}&level=problems`,
																title: `${plugin.label} · ${isEn ? 'Logs' : '日志'}`,
															})
														}
													>
														<IconTerminal2 size={13} />
													</ActionIcon>
												</Tooltip>
											)}
											<ActionIcon
												component={RouterLinkAdapter}
												to={`/plugins/${plugin.route}`}
												size="xs"
												variant="subtle"
												color="gray"
												aria-label={plugin.label}
											>
												<IconArrowRight size={13} />
											</ActionIcon>
										</Group>
									</Group>
								))}
							</Stack>
						)}
					</Stack>
				</Paper>

				{(sections.length > 0 || ungroupedPlugins.length > 0) && (
					<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
						{ungroupedPlugins.length > 0 && (
							<Paper withBorder p="sm" radius="md">
								<Stack gap={6}>
									<Group justify="space-between" gap="xs">
										<Text size="sm" fw={650} truncate>
											{isEn ? 'Ungrouped' : '未分组'}
										</Text>
										<Badge size="xs" variant="light" color="gray">
											{ungroupedPlugins.filter((p) => p.lifecycleState === 'running').length}/
											{ungroupedPlugins.length}
										</Badge>
									</Group>
									<Group gap={4} wrap="wrap">
										{ungroupedPlugins.slice(0, 8).map((plugin) => (
											<Button
												key={plugin.route}
												component={RouterLinkAdapter}
												to={`/plugins/${plugin.route}`}
												size="compact-xs"
												variant="default"
											>
												{plugin.label}
											</Button>
										))}
										{ungroupedPlugins.length > 8 && (
											<Text size="xs" c="dimmed" px={4}>
												+{ungroupedPlugins.length - 8}
											</Text>
										)}
									</Group>
								</Stack>
							</Paper>
						)}
						{sections.map((section) => {
							const groupPlugins = section.nodes
								.map((address) => statusByKey.get(pluginNodeIndexKey(address)))
								.filter((p): p is PluginStatusEntry => Boolean(p))
							const running = groupPlugins.filter((p) => p.lifecycleState === 'running').length
							return (
								<Paper key={section.sectionId} withBorder p="sm" radius="md">
									<Stack gap={6}>
										<Group justify="space-between" gap="xs">
											<Text size="sm" fw={650} truncate>
												{section.name}
											</Text>
											<Badge size="xs" variant="light" color="gray">
												{running}/{groupPlugins.length}
											</Badge>
										</Group>
										<Group gap={4} wrap="wrap">
											{groupPlugins.slice(0, 6).map((plugin) => (
												<Button
													key={plugin.route}
													component={RouterLinkAdapter}
													to={`/plugins/${plugin.route}`}
													size="compact-xs"
													variant="default"
												>
													{plugin.label}
												</Button>
											))}
											{groupPlugins.length > 6 && (
												<Text size="xs" c="dimmed" px={4}>
													+{groupPlugins.length - 6}
												</Text>
											)}
										</Group>
									</Stack>
								</Paper>
							)
						})}
					</SimpleGrid>
				)}

				<Paper withBorder p="sm" radius="md" style={{ background: 'var(--plx-raised)' }}>
					<Group gap="xs" wrap="wrap" align="center">
						<Group gap={4}>
							<IconSearch size={13} aria-hidden />
							<Text size="xs" fw={600} c="dimmed">
								{isEn ? 'Quick directory search:' : '目录快捷搜索语法：'}
							</Text>
						</Group>
						{[
							{ token: '@', desc: isEn ? '@package' : '@包名' },
							{ token: 'ref:', desc: 'ref:' },
							{ token: 'exec:', desc: isEn ? 'exec:worker' : 'exec:运行模式' },
						].map((item) => (
							<Button
								key={item.token}
								size="compact-xs"
								variant="default"
								ff="monospace"
								onClick={() => applySearchTip(item.token)}
							>
								{item.desc}
							</Button>
						))}
					</Group>
				</Paper>
			</Stack>
		</ScrollArea>
	)
}

export const Route = createFileRoute('/_workbench/plugins/')({
	validateSearch: validatePluginsIndexSearch,
	staticData: { worksplit: { title: '插件' } },
	component: PluginsIndexRoute,
})
