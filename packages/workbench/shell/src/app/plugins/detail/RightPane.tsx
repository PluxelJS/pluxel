import { m } from '#i18n/messages'
import { useContext, useState } from 'react'
import { QueryClientContext, useQuery, useQueryClient } from '@tanstack/react-query'
import { pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import {
	runtimeErrorMessage,
	useOptionalRuntimeManagementClient,
	useRuntimeManagementClient,
} from '../../../runtime'
import { ConfigYamlEditor } from '../config/ConfigYamlEditor'
import {
	Alert,
	Button,
	Center,
	Group,
	Loader,
	Menu,
	SegmentedControl,
	Text,
	Tooltip,
} from '@mantine/core'
import {
	IconAlertTriangle,
	IconChevronDown,
	IconExternalLink,
	IconKey,
	IconRotateClockwise,
	IconSettingsOff,
	IconTerminal2,
} from '@tabler/icons-react'
import { EmptyState, ErrorState } from '../../../components'
import {
	useOptionalWorkbenchTargetSnapshot,
	useResolvedWorkbenchRoute,
	useWorkbenchTabs,
	WorkbenchEntryView,
} from '../../../workbench/runtime'
import { resolveVaultEntryHref } from '../../../workbench/entry-link'
import { DocumentTabs } from '../../workbench/DocumentTabs'
import { WorkbenchEntryIcon } from '../../workbench/WorkbenchEntryIcon'
import { useOptionalWorkspaceNavigation } from '../../workbench/context'
import { useOptionalWorkbenchDocument } from '../../workbench/document'
import { useCurrentPathname } from '../../router/useCurrentRoute'
import { parsePluginDetailHref, buildPluginDetailHref } from '../../../workbench/paths'
import { openConsoleLogsDrawer, openLogsTab } from '../../log_viewer/openLogs'
import { WorkbenchRouteRenderer } from '../../router/workbench/WorkbenchRouteRenderer'
import { notifyAndRecord } from '../../notifications/notifyBridge'
import { writePluginConfig, type PluginConfigState } from '../config/usePluginConfig'
import type { ConfigResultOk } from '@pluxel/services/management/client'
import { ConfigForm, hasVisibleConfigField } from '../config/ConfigForm'
import { isBlockingAttention, pluginAttention } from '../pluginOverviewModel'
import { executePluginLifecycleCommand } from '../usePluginLifecycle'
import { ActionBar } from './controls/ActionBar'
import { usePluginScope } from './context'
import { usePluginDetailSearch } from './pluginDetailSearchState'
import { useWorkspaceSession } from '../../workbench/workspaceContext'
import { useWorkbenchState } from '@worksplit/react'
import { RouterLinkAdapter } from '../../router/RouterLinkAdapter'
import { buildOutboundHttpNodeHref, PLUGIN_OUTBOUND_HTTP_PATH } from '../../outbound-http/paths'
import { OutboundHttpSettings } from '../../outbound-http/OutboundHttpSettings'

const EMPTY_PARAMS = Object.freeze({})

function OptionalPluginVaultButton({ owner }: { owner: PluginNodeAddress }) {
	const client = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	if (!client || !queryClient) return null
	return <PluginVaultButton owner={owner} />
}

function OptionalActionBar({ active }: { active: boolean }) {
	const client = useOptionalRuntimeManagementClient()
	const queryClient = useContext(QueryClientContext)
	if (!client || !queryClient) return null
	return <ActionBar active={active} />
}

function PluginVaultButton({ owner }: { owner: PluginNodeAddress }) {
	const locale = useOptionalAppLocale()
	const client = useOptionalRuntimeManagementClient()
	const workbenchSnapshot = useOptionalWorkbenchTargetSnapshot(null)
	const vaultEntry = resolveVaultEntryHref(workbenchSnapshot)
	const scopesQuery = useQuery({
		queryKey: ['management', 'security', 'vault', 'scopes'],
		queryFn: () => client!.security.vault.scopes(),
		enabled: Boolean(client),
		staleTime: 30_000,
	})
	const ownerKey = pluginNodeIndexKey(owner)
	const matching = (scopesQuery.data ?? []).filter(
		(scope) => pluginNodeIndexKey(scope.owner) === ownerKey,
	)
	if (matching.length === 0) return null

	let kvTotal = 0
	let blobTotal = 0
	let hasCounts = false
	for (const scope of matching) {
		if (scope.kvCount !== null) {
			kvTotal += scope.kvCount
			hasCounts = true
		}
		if (scope.blobCount !== null) {
			blobTotal += scope.blobCount
			hasCounts = true
		}
	}
	const summary = hasCounts ? `Vault (${kvTotal + blobTotal})` : m['plugin.vault']({}, { locale })
	return (
		<Tooltip
			label={
				hasCounts
					? m['plugin.openVaultCredentialsKvBlob']({ kvTotal, blobTotal }, { locale })
					: m['plugin.openVaultCredentials']({}, { locale })
			}
		>
			<Button
				size="compact-sm"
				variant="light"
				color="indigo"
				component={RouterLinkAdapter}
				to={vaultEntry.href}
				leftSection={<IconKey size={13} aria-hidden />}
			>
				{summary}
			</Button>
		</Tooltip>
	)
}

export function RightPane({ config }: { config: PluginConfigState }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const navigation = useOptionalWorkspaceNavigation()
	const { status } = usePluginScope()
	const {
		address: owner,
		label: { text: pluginLabel },
		route: pluginRoute,
	} = status
	const attention = pluginAttention(status, locale)
	const blockingIssue = isBlockingAttention(attention) && attention?.message ? attention : null
	const { entries, snapshot } = useWorkbenchTabs(owner)
	const pathname = useCurrentPathname()
	const restPath = parsePluginDetailHref(pathname)?.path ?? ''
	const outboundHttp = restPath === PLUGIN_OUTBOUND_HTTP_PATH
	const isConfig = !restPath || restPath === '/config' || outboundHttp
	const search = usePluginDetailSearch()
	const session = useWorkspaceSession()
	const id = useOptionalWorkbenchDocument()?.id ?? null
	const active = useWorkbenchState(session.workbench, (state) => state.activeDocumentId === id)
	const selectedEntry = search.entry
		? entries.find((candidate) => candidate.descriptor.key === search.entry)
		: undefined
	if (!isConfig)
		return (
			<RouteContent
				target={owner}
				displayName={pluginLabel}
				displayPath={pathname}
				restPath={restPath}
			/>
		)
	const publishedRoutes = (snapshot.routes ?? [])
		.filter(
			(candidate) =>
				pluginNodeIndexKey(candidate.entry.target.node) === pluginNodeIndexKey(owner) &&
				candidate.entry.placement.kind === 'route' &&
				Boolean(candidate.entry.placement.navigation) &&
				!candidate.compiled.segments.some((segment) => Boolean(segment.parameter)),
		)
		.flatMap((route) => {
			const p = route.entry.placement
			if (p.kind !== 'route') return []
			return [
				{
					key: route.entry.descriptor.key,
					label: p.navigation?.label ?? p.title ?? p.path,
					icon: p.icon,
					to: p.path,
				},
			]
		})
	const detailHref = buildPluginDetailHref(owner)
	const explicitConfig = restPath === '/config'
	const defaultEntry = entries.find(
		(candidate) => candidate.placement.kind === 'tab' && candidate.placement.default === true,
	)
	const otherEntries = defaultEntry
		? entries.filter((candidate) => candidate !== defaultEntry)
		: entries
	const waitingForDefaultTab = Boolean(
		restPath === '' &&
		!search.entry &&
		status.lifecycleState === 'running' &&
		snapshot.state === 'loading',
	)
	const tabSectionOf = (entry: (typeof entries)[number], isDefaultTab: boolean) => ({
		value: `entry:${entry.descriptor.key}`,
		label:
			entry.placement.kind === 'tab'
				? (entry.placement.label ?? entry.descriptor.key)
				: entry.descriptor.key,
		icon:
			entry.placement.kind === 'tab' && entry.placement.icon ? (
				<WorkbenchEntryIcon icon={entry.placement.icon} icons={snapshot.layout?.icons} size={14} />
			) : undefined,
		to: detailHref,
		...(isDefaultTab ? {} : { search: { entry: entry.descriptor.key } }),
	})
	const defaultTabSection = defaultEntry ? [tabSectionOf(defaultEntry, true)] : []
	const otherTabSections = otherEntries.map((entry) => tabSectionOf(entry, false))
	const missingEntrySection =
		search.entry && !selectedEntry
			? [
					{
						value: `entry:${search.entry}`,
						label: search.entry,
						to: detailHref,
						search: { entry: search.entry },
					},
				]
			: []
	const sections = [
		...defaultTabSection,
		{
			value: 'config',
			label: m['config.tabConfig']({}, opts),
			to: defaultEntry ? buildPluginDetailHref(owner, '/config') : detailHref,
		},
		...otherTabSections,
		...missingEntrySection,
		{
			value: 'outbound-http',
			label: m['config.tabOutboundHttp']({}, opts),
			to: buildOutboundHttpNodeHref(owner),
		},
	]
	const activeEntry = search.entry
		? selectedEntry
		: !explicitConfig && !outboundHttp
			? defaultEntry
			: undefined
	const activeTabValue = search.entry
		? `entry:${search.entry}`
		: outboundHttp
			? 'outbound-http'
			: !explicitConfig && defaultEntry
				? `entry:${defaultEntry.descriptor.key}`
				: 'config'
	const panelMode = activeEntry
		? activeEntry.descriptor.kind === 'content'
			? 'flush'
			: 'flush-scroll'
		: 'padded'
	const pluginPages = [
		...entries.map((entry) => ({
			key: entry.descriptor.key,
			label:
				entry.placement.kind === 'tab'
					? (entry.placement.label ?? entry.descriptor.key)
					: entry.descriptor.key,
			to: `${detailHref}?entry=${encodeURIComponent(entry.descriptor.key)}`,
		})),
		...publishedRoutes,
	]
	return (
		<DocumentTabs
			title={pluginLabel}
			label={m['plugin.settingsAriaLabel']({}, opts)}
			value={activeTabValue}
			sections={sections}
			panelMode={panelMode}
			actions={
				<Group gap={6} wrap="wrap">
					<OptionalPluginVaultButton owner={owner} />
					<Tooltip label={m['plugin.inspectorOpenConsoleLogs']({}, opts)}>
						<Button
							size="compact-sm"
							variant="default"
							leftSection={<IconTerminal2 size={14} aria-hidden />}
							onClick={() => openConsoleLogsDrawer(session)}
						>
							{m['plugin.openLogsButton']({}, opts)}
						</Button>
					</Tooltip>
					{publishedRoutes.length === 1 && (
						<Button
							size="compact-sm"
							variant="light"
							component={RouterLinkAdapter}
							to={publishedRoutes[0]!.to}
							leftSection={
								publishedRoutes[0]!.icon ? (
									<WorkbenchEntryIcon
										icon={publishedRoutes[0]!.icon}
										icons={snapshot.layout?.icons}
										size={14}
									/>
								) : undefined
							}
							rightSection={<IconExternalLink size={13} aria-hidden />}
						>
							{m['plugin.openRoutePage']({ label: publishedRoutes[0]!.label }, opts)}
						</Button>
					)}
					{publishedRoutes.length > 1 && (
						<Menu position="bottom-end">
							<Menu.Target>
								<Button
									size="compact-sm"
									variant="default"
									rightSection={<IconChevronDown size={14} aria-hidden />}
								>
									{m['config.pluginPages']({}, opts)}
								</Button>
							</Menu.Target>
							<Menu.Dropdown>
								{publishedRoutes.map((route) => (
									<Menu.Item
										key={route.key}
										component={RouterLinkAdapter}
										to={route.to}
										leftSection={
											route.icon ? (
												<WorkbenchEntryIcon
													icon={route.icon}
													icons={snapshot.layout?.icons}
													size={14}
												/>
											) : undefined
										}
									>
										{route.label}
									</Menu.Item>
								))}
							</Menu.Dropdown>
						</Menu>
					)}
					<OptionalActionBar active={active} />
				</Group>
			}
		>
			{!activeEntry && !search.entry && blockingIssue && (
				<Alert
					color={blockingIssue.tone === 'error' ? 'red' : 'yellow'}
					variant="light"
					icon={<IconAlertTriangle size={15} />}
					py="xs"
					px="sm"
					mb="xs"
					radius="sm"
				>
					<Group justify="space-between" align="center" gap="xs" wrap="nowrap">
						<Text size="xs" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
							<Text span fw={700}>
								{blockingIssue.label}：
							</Text>
							{blockingIssue.message}
						</Text>
						{navigation && (
							<Button
								size="compact-xs"
								variant="subtle"
								color={blockingIssue.tone === 'error' ? 'red' : 'yellow'}
								leftSection={<IconTerminal2 size={12} />}
								onClick={() =>
									openLogsTab(navigation, {
										plugin: owner,
										pluginLabel,
										problemsOnly: true,
										locale,
									})
								}
							>
								{m['plugin.problemLogs']({}, { locale })}
							</Button>
						)}
					</Group>
				</Alert>
			)}
			{search.entry ? (
				selectedEntry ? (
					<WorkbenchEntryView
						entry={selectedEntry}
						frame="shell"
						layoutRevision={snapshot.layout?.revision ?? 0}
						params={EMPTY_PARAMS}
					/>
				) : (
					<EmptyState
						title={m['plugin.entryUnavailableTitle']({}, opts)}
						description={m['plugin.entryUnavailableDesc']({ entry: search.entry }, opts)}
					/>
				)
			) : outboundHttp ? (
				<OutboundHttpSettings owner={owner} />
			) : waitingForDefaultTab ? (
				<Center style={{ flex: 1, gap: 8 }}>
					<Loader size="sm" />
				</Center>
			) : !explicitConfig && defaultEntry ? (
				<WorkbenchEntryView
					entry={defaultEntry}
					frame="shell"
					layoutRevision={snapshot.layout?.revision ?? 0}
					params={EMPTY_PARAMS}
				/>
			) : (
				<ConfigContent
					key={pluginRoute}
					config={config}
					owner={owner}
					displayName={pluginLabel}
					active={active}
					pluginPages={pluginPages}
				/>
			)}
		</DocumentTabs>
	)
}

function ConfigContent({
	config,
	owner,
	displayName,
	active,
	pluginPages,
}: {
	config: PluginConfigState
	owner: PluginNodeAddress
	displayName: string
	active: boolean
	pluginPages: readonly { key: string; label: string; to: string }[]
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [yaml, setYaml] = useState(false)
	const [dirty, setDirty] = useState(false)
	if (config.error && !config.data?.snapshot)
		return (
			<ErrorState
				title={m['config.loadErrorTitle']({}, opts)}
				message={config.error.message}
				onRetry={() => void config.refetch()}
				minHeight={200}
			/>
		)
	if (config.loading && !config.data)
		return (
			<Center style={{ flex: 1, gap: 8 }}>
				<Loader size="sm" />
				<Text c="dimmed">{m['config.loading']({}, opts)}</Text>
			</Center>
		)
	if (!config.data?.snapshot)
		return (
			<EmptyState
				icon={<IconSettingsOff size={28} />}
				title={m['config.emptyTitle']({}, opts)}
				description={m['config.emptyDescription']({}, opts)}
				action={
					pluginPages.length > 0 ? (
						<Group gap="xs" justify="center" wrap="wrap">
							{pluginPages.map((page) => (
								<Button
									key={page.key}
									size="xs"
									variant="light"
									component={RouterLinkAdapter}
									to={page.to}
								>
									{m['plugin.open']({ label: page.label }, { locale })}
								</Button>
							))}
						</Group>
					) : undefined
				}
				minHeight={200}
			/>
		)
	const snapshot = config.data.snapshot
	const readBlocked = config.loading || Boolean(config.error)
	const hasForm = config.data.sections.some(({ fields }) => fields.some(hasVisibleConfigField))
	const modeControl = hasForm ? (
		<Tooltip label={m['config.modeSwitchDirtyHint']({}, opts)} disabled={!dirty} withArrow>
			<div>
				<SegmentedControl
					size="xs"
					value={yaml ? 'yaml' : 'form'}
					disabled={dirty}
					onChange={(next) => setYaml(next === 'yaml')}
					data={[
						{ label: m['config.modeForm']({}, opts), value: 'form' },
						{ label: m['config.modeYaml']({}, opts), value: 'yaml' },
					]}
					aria-label={m['config.modeAriaLabel']({}, opts)}
				/>
			</div>
		</Tooltip>
	) : undefined
	const showRestartNotice = snapshot.ok && snapshot.applyFailure?.code === 'restart_required'
	const showRetryApply =
		snapshot.ok &&
		snapshot.application === 'saved-not-applied' &&
		snapshot.applyFailure?.code !== 'restart_required'

	return (
		<div className="plx-pluginWorkbench__configShell">
			{config.error ? (
				<Alert color="yellow" py="xs" px="sm" mb="xs">
					<Group gap="xs" wrap="nowrap">
						<Text size="xs" style={{ flex: 1, overflowWrap: 'anywhere' }}>
							{m['plugin.refreshFailedShowingPreviousData']({ error: config.error.message }, opts)}
						</Text>
						<Button size="compact-xs" variant="default" onClick={() => void config.refetch()}>
							{m['common.retry']({}, opts)}
						</Button>
					</Group>
				</Alert>
			) : config.loading ? (
				<Text size="xs" c="dimmed" role="status">
					{m['config.loading']({}, opts)}
				</Text>
			) : showRestartNotice || showRetryApply ? (
				<Group gap="xs" className="plx-pluginWorkbench__configApplyBanner">
					{showRestartNotice ? (
						<>
							<Text size="xs" c="orange" role="status">
								{m['config.restartRequired']({}, opts)}
							</Text>
							<RestartPluginNowButton
								owner={owner}
								displayName={displayName}
								refetch={config.refetch}
							/>
						</>
					) : null}
					{showRetryApply ? (
						<RetryConfigApply key={snapshot.desiredRevision} owner={owner} snapshot={snapshot} />
					) : null}
				</Group>
			) : null}
			{yaml || !hasForm ? (
				<ConfigYamlEditor
					owner={owner}
					snapshot={snapshot}
					readBlocked={readBlocked}
					sections={config.data.sections}
					onDirtyChange={setDirty}
					modeControl={modeControl}
				/>
			) : (
				<ConfigForm
					owner={owner}
					displayName={displayName}
					snapshot={snapshot}
					readBlocked={readBlocked}
					sections={config.data.sections}
					active={active}
					onDirtyChange={setDirty}
					modeControl={modeControl}
				/>
			)}
		</div>
	)
}

function RestartPluginNowButton({
	owner,
	displayName,
	refetch,
}: {
	owner: PluginNodeAddress
	displayName: string
	refetch: PluginConfigState['refetch']
}) {
	const locale = useOptionalAppLocale()
	const management = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const [restarting, setRestarting] = useState(false)

	async function restartNow() {
		setRestarting(true)
		try {
			const batch = await executePluginLifecycleCommand({
				management,
				queryClient,
				owner,
				label: displayName,
				command: 'restart',
				locale,
			})
			if (batch) await refetch()
		} catch (error: unknown) {
			notifyAndRecord({
				title: m['config.loadErrorTitle']({}, { locale }),
				message: runtimeErrorMessage(error, m['common.operationFailed']({}, { locale })),
				color: 'red',
			})
		} finally {
			setRestarting(false)
		}
	}

	return (
		<Button
			size="compact-xs"
			variant="light"
			color="orange"
			leftSection={<IconRotateClockwise size={13} />}
			loading={restarting}
			onClick={() => void restartNow()}
		>
			{m['plugin.restartNow']({}, { locale })}
		</Button>
	)
}

function RetryConfigApply({
	owner,
	snapshot,
}: {
	owner: PluginNodeAddress
	snapshot: ConfigResultOk
}) {
	const queryClient = useQueryClient()
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const [retrying, setRetrying] = useState(false)
	const [failure, setFailure] = useState('')
	async function retry() {
		setRetrying(true)
		setFailure('')
		try {
			const result = await writePluginConfig(queryClient, owner, () =>
				management.config.apply(owner, snapshot.desiredRevision),
			)
			if (result.ok === false) setFailure(result.message)
		} catch (error) {
			setFailure(error instanceof Error ? error.message : String(error))
		} finally {
			setRetrying(false)
		}
	}
	return (
		<>
			<Button size="xs" variant="light" loading={retrying} onClick={() => void retry()}>
				{m['config.retryApply']({}, opts)}
			</Button>
			<Text size="sm" c="red" role="alert">
				{failure || snapshot.applyFailure?.message || m['config.applyFallbackError']({}, opts)}
			</Text>
		</>
	)
}

function RouteContent({
	target,
	displayName,
	displayPath,
	restPath,
}: {
	target: PluginNodeAddress
	displayName: string
	displayPath: string
	restPath: string
}) {
	const { route, snapshot } = useResolvedWorkbenchRoute(target, restPath)
	return (
		<WorkbenchRouteRenderer
			target={target}
			displayName={displayName}
			displayPath={displayPath}
			route={route}
			snapshot={snapshot}
		/>
	)
}
