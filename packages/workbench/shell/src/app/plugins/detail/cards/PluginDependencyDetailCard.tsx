import {
	ActionIcon,
	Badge,
	Box,
	Group,
	Loader,
	Paper,
	Select,
	Stack,
	Text,
	TextInput,
	Textarea,
	Tooltip,
} from '@mantine/core'
import { openConfirmModal } from '@mantine/modals'
import {
	formatPluginDefinitionReference,
	formatPluginNodeReference,
	pluginDefinitionIndexKey,
	pluginDefinitionAddressEqual,
	pluginNodeIndexKey,
} from '@pluxel/core'
import { IconPlus, IconRefresh, IconTopologyStar3, IconTrash } from '@tabler/icons-react'
import { type ElementType, type ReactNode } from 'react'
import {
	type PluginDependencyGraphEdge,
	type PluginDependencyGraphNode,
} from '@pluxel/services/management/client'
import {
	type PluginDependencyDetail,
	type PluginDependencyEndpoint,
	type PluginDependent,
} from '../../pluginDependencyGraphSelectors'
import { usePluginDependencyDetail } from '../context'
import { RouterLinkAdapter } from '../../../router/RouterLinkAdapter'
import { buildPluginGraphEdgeHref } from '../../../plugin-graph/pluginGraphRoute'
import {
	buildConsumerOverrideSelection,
	isConsumerOverrideConfigurable,
	providerAddressDisplayName,
	usePluginDependencyControls,
} from '../usePluginDependencyControls'
import { runtimeErrorMessage } from '../../../../runtime'
import { notifyAndRecord } from '../../../notifications/notifyBridge'
import { m, type Locale } from '#i18n'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { PluginProvidedCapability, usePluginProviderPolicy } from './PluginProvidedCapability'
import { describePluginPolicyTarget } from '../../pluginOverviewModel'

type DetailLinkComponent = ElementType<{
	to: string
	children: ReactNode
	className?: string
	title?: string
	'aria-label'?: string
}>

type RelationBadge = Readonly<{
	label: string
	color: string
	variant?: 'light' | 'outline'
}>

function nodeIssue(node: PluginDependencyGraphNode, locale: Locale): RelationBadge | null {
	const opts = { locale }
	const status = node.status
	if (status.availability !== 'available')
		return { label: m['plugin.status.unavailable']({}, opts), color: 'red' }
	if (status.lifecycleState === 'stopped' && status.desiredState === 'running') {
		return { label: m['plugin.deps.waitingRun']({}, opts), color: 'yellow' }
	}
	if (status.lifecycleState === 'stopped') {
		return { label: m['plugin.status.stopped']({}, opts), color: 'gray', variant: 'outline' }
	}
	return null
}

function endpointDisplayName(endpoint: PluginDependencyEndpoint): string {
	return endpoint.state === 'status'
		? endpoint.node.status.displayName
		: endpoint.address.definition.exportName
}

function endpointReference(endpoint: PluginDependencyEndpoint): string {
	return endpoint.state === 'status'
		? formatPluginNodeReference(endpoint.node.status.address)
		: formatPluginNodeReference(endpoint.address)
}

function endpointBadges(
	endpoint: PluginDependencyEndpoint | null,
	edge: PluginDependencyGraphEdge,
	locale: Locale,
): readonly RelationBadge[] {
	const opts = { locale }
	if (!endpoint)
		return [{ label: m['plugin.deps.unresolved']({}, opts), color: 'red', variant: 'outline' }]
	const badges: RelationBadge[] = []
	if (endpoint.state === 'absent') {
		badges.push({ label: m['plugin.deps.absent']({}, opts), color: 'gray', variant: 'outline' })
	} else {
		const issue = nodeIssue(endpoint.node, locale)
		if (issue) badges.push(issue)
		if (!edge.effective)
			badges.push({
				label: m['plugin.deps.ineffective']({}, opts),
				color: 'gray',
				variant: 'outline',
			})
	}

	if (edge.resolution.state === 'resolved' && edge.resolution.via !== 'direct') {
		badges.push({
			label:
				edge.resolution.via === 'provider-default'
					? m['plugin.deps.viaDefault']({}, opts)
					: m['plugin.deps.viaOverride']({}, opts),
			color: 'blue',
			variant: 'outline',
		})
	}
	return badges
}

function RelationGraphLink({
	edge,
	label,
	LinkComponent,
}: {
	edge: PluginDependencyGraphEdge
	label: string
	LinkComponent: DetailLinkComponent
}) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const canonicalEdge = `${formatPluginNodeReference(edge.consumer)} → ${formatPluginDefinitionReference(edge.requirement)}`
	return (
		<LinkComponent
			to={buildPluginGraphEdgeHref(edge.consumer, edge.requirement)}
			className="plx-pluginDependencyDetail__graphLink"
			aria-label={isEn ? `Locate ${label} in dependency graph` : `在依赖图中定位 ${label}`}
			title={
				isEn ? `Locate in dependency graph\n${canonicalEdge}` : `在依赖图中定位\n${canonicalEdge}`
			}
		>
			<IconTopologyStar3 size={14} stroke={1.8} aria-hidden="true" />
		</LinkComponent>
	)
}

function RelationRow({
	name,
	reference,
	detailHref,
	badges,
	edge,
	LinkComponent,
	children,
}: {
	name: string
	reference: string
	detailHref?: string
	badges: readonly RelationBadge[]
	edge: PluginDependencyGraphEdge
	LinkComponent: DetailLinkComponent
	children?: ReactNode
}) {
	return (
		<div className="plx-pluginDependencyDetail__relation" role="listitem">
			{detailHref ? (
				<LinkComponent
					to={detailHref}
					className="plx-pluginDependencyDetail__endpointLink"
					title={reference}
				>
					{name}
				</LinkComponent>
			) : (
				<span className="plx-pluginDependencyDetail__endpointName" title={reference}>
					{name}
				</span>
			)}
			<div className="plx-pluginDependencyDetail__relationMeta">
				{badges.map((badge) => (
					<Badge
						key={`${badge.label}:${badge.color}`}
						className="plx-pluginDependencyDetail__badge"
						variant={badge.variant ?? 'light'}
						color={badge.color}
						size="xs"
						radius="sm"
					>
						{badge.label}
					</Badge>
				))}
				<RelationGraphLink edge={edge} label={name} LinkComponent={LinkComponent} />
			</div>
			{children ? (
				<div className="plx-pluginDependencyDetail__implementation">{children}</div>
			) : null}
		</div>
	)
}

function EndpointRelationRow({
	endpoint,
	edge,
	LinkComponent,
	children,
}: {
	endpoint: PluginDependencyEndpoint | null
	edge: PluginDependencyGraphEdge
	LinkComponent: DetailLinkComponent
	children?: ReactNode
}) {
	const locale = useOptionalAppLocale()
	const providerName = endpoint ? endpointDisplayName(endpoint) : null
	const providerDefinition = endpoint
		? (endpoint.state === 'status' ? endpoint.node.status.address : endpoint.address).definition
		: null
	const name =
		providerDefinition && !pluginDefinitionAddressEqual(providerDefinition, edge.requirement)
			? `${edge.requirement.exportName} → ${providerName}`
			: (providerName ?? edge.requirement.exportName)
	const reference = endpoint
		? endpointReference(endpoint)
		: formatPluginDefinitionReference(edge.requirement)
	const detailHref =
		endpoint?.state === 'status' ? `/plugins/${endpoint.node.status.route}` : undefined
	return (
		<RelationRow
			name={name}
			reference={reference}
			detailHref={detailHref}
			badges={endpointBadges(endpoint, edge, locale)}
			edge={edge}
			LinkComponent={LinkComponent}
		>
			{children}
		</RelationRow>
	)
}

function RequiredRelations({
	detail,
	LinkComponent,
	controlFor,
}: {
	detail: PluginDependencyDetail
	LinkComponent: DetailLinkComponent
	controlFor?: (dependency: PluginDependencyDetail['required'][number]) => ReactNode
}) {
	const locale = useOptionalAppLocale()
	return (
		<RelationSection
			title={m['plugin.deps.requiredSection']({}, { locale })}
			count={detail.required.length}
		>
			{detail.required.map(({ edge, provider }) => (
				<EndpointRelationRow
					key={formatPluginDefinitionReference(edge.requirement)}
					endpoint={provider}
					edge={edge}
					LinkComponent={LinkComponent}
				>
					{controlFor?.({ edge, provider })}
				</EndpointRelationRow>
			))}
		</RelationSection>
	)
}

function OptionalRelations({
	detail,
	LinkComponent,
}: {
	detail: PluginDependencyDetail
	LinkComponent: DetailLinkComponent
}) {
	const locale = useOptionalAppLocale()
	return (
		<RelationSection
			title={locale === 'en' ? 'Optional integrations' : '可选集成'}
			count={detail.optional.length}
		>
			{detail.optional.map(({ edge, provider }) => (
				<EndpointRelationRow
					key={formatPluginDefinitionReference(edge.requirement)}
					endpoint={provider}
					edge={edge}
					LinkComponent={LinkComponent}
				/>
			))}
		</RelationSection>
	)
}

function DependentRow({
	dependent,
	LinkComponent,
}: {
	dependent: PluginDependent
	LinkComponent: DetailLinkComponent
}) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const status = dependent.consumer.status
	const badges: RelationBadge[] = [
		{
			label:
				dependent.edge.mode === 'required'
					? isEn
						? 'Required'
						: '必须'
					: isEn
						? 'Optional'
						: '可选',
			color: dependent.edge.mode === 'required' ? 'indigo' : 'cyan',
		},
	]
	const issue = nodeIssue(dependent.consumer, locale)
	if (issue) badges.push(issue)
	if (!dependent.edge.effective) {
		badges.push({
			label: m['plugin.deps.ineffective']({}, { locale }),
			color: 'gray',
			variant: 'outline',
		})
	}
	return (
		<RelationRow
			name={status.displayName}
			reference={formatPluginNodeReference(status.address)}
			detailHref={`/plugins/${status.route}`}
			badges={badges}
			edge={dependent.edge}
			LinkComponent={LinkComponent}
		/>
	)
}

function Dependents({
	detail,
	LinkComponent,
}: {
	detail: PluginDependencyDetail
	LinkComponent: DetailLinkComponent
}) {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const { effective, inactive } = detail.dependents
	const summary = [
		effective.length > 0
			? isEn
				? `${effective.length} active`
				: `${effective.length} 生效`
			: null,
		inactive.length > 0
			? isEn
				? `${inactive.length} inactive`
				: `${inactive.length} 未生效`
			: null,
	]
		.filter((part): part is string => part !== null)
		.join(' · ')
	const dependents = [...effective, ...inactive]
	return (
		<RelationSection
			title={isEn ? 'Dependents' : '被依赖'}
			count={dependents.length}
			summary={summary || undefined}
		>
			{dependents.map((dependent) => (
				<DependentRow
					key={`${formatPluginNodeReference(dependent.consumer.status.address)}:${formatPluginDefinitionReference(dependent.edge.requirement)}`}
					dependent={dependent}
					LinkComponent={LinkComponent}
				/>
			))}
		</RelationSection>
	)
}

function RelationSection({
	title,
	count,
	summary,
	children,
}: {
	title: string
	count: number
	summary?: string
	children: ReactNode
}) {
	if (count === 0) return null
	return (
		<section className="plx-pluginDependencyDetail__section">
			<div className="plx-pluginDependencyDetail__sectionHeader">
				<Text component="h3" className="plx-pluginDependencyDetail__sectionTitle">
					{title}
					<span className="plx-pluginDependencyDetail__sectionCount">{count}</span>
				</Text>
				{summary ? (
					<span className="plx-pluginDependencyDetail__sectionSummary">{summary}</span>
				) : null}
			</div>
			<div className="plx-pluginDependencyDetail__relations" role="list">
				{children}
			</div>
		</section>
	)
}

export function PluginDependencyDetailContent({
	detail,
	LinkComponent,
	requiredControl,
	providedCapability,
}: {
	detail: PluginDependencyDetail
	LinkComponent: DetailLinkComponent
	requiredControl?: (dependency: PluginDependencyDetail['required'][number]) => ReactNode
	providedCapability?: ReactNode
}) {
	const locale = useOptionalAppLocale()
	const relationCount =
		detail.required.length +
		detail.optional.length +
		detail.dependents.effective.length +
		detail.dependents.inactive.length
	return (
		<div className="plx-pluginDependencyDetail">
			{relationCount === 0 && (
				<Text size="xs" c="dimmed">
					{m['plugin.deps.empty']({}, { locale })}
				</Text>
			)}
			<RequiredRelations
				detail={detail}
				LinkComponent={LinkComponent}
				controlFor={requiredControl}
			/>
			<OptionalRelations detail={detail} LinkComponent={LinkComponent} />
			{providedCapability}
			<Dependents detail={detail} LinkComponent={LinkComponent} />
		</div>
	)
}

export function PluginDependencyDetailCard() {
	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const graph = usePluginDependencyDetail()
	const controls = usePluginDependencyControls()
	const providerPolicy = usePluginProviderPolicy(controls.refresh)
	const renderRequiredControl = (dependency: PluginDependencyDetail['required'][number]) => {
		const key = pluginDefinitionIndexKey(dependency.edge.requirement)
		const row = controls.byRequirement.get(key)
		if (!row || !isConsumerOverrideConfigurable(row)) return null
		return <DependencyImplementationControl row={row} controls={controls} />
	}
	const loading = graph.isLoading || controls.isLoading || providerPolicy.loading
	return (
		<Paper
			component="section"
			aria-label={isEn ? 'Dependencies' : '依赖管理'}
			withBorder
			p="xs"
			bg="var(--plx-raised)"
		>
			<Stack gap="xs">
				<Group gap={6}>
					<Text component="h2" size="sm" fw={600} m={0}>
						{isEn ? 'Dependencies' : '依赖管理'}
					</Text>
					<Tooltip
						label={
							loading
								? m['common.loading']({}, { locale })
								: isEn
									? 'Refresh dependencies and candidate providers'
									: '刷新依赖关系与候选实现'
						}
						withArrow
					>
						<ActionIcon
							size="sm"
							variant="subtle"
							onClick={() => void controls.refresh()}
							disabled={loading}
							aria-label={isEn ? 'Refresh dependencies' : '刷新依赖管理'}
						>
							{loading ? <Loader size={13} /> : <IconRefresh size={14} />}
						</ActionIcon>
					</Tooltip>
					{graph.isStale ? (
						<Badge variant="outline" color="yellow" size="xs">
							{isEn ? 'Stale' : '数据待刷新'}
						</Badge>
					) : null}
				</Group>

				{graph.detail ? (
					<PluginDependencyDetailContent
						detail={graph.detail}
						LinkComponent={RouterLinkAdapter}
						requiredControl={renderRequiredControl}
						providedCapability={<PluginProvidedCapability control={providerPolicy} />}
					/>
				) : graph.isLoading ? (
					<Group gap="xs" wrap="nowrap">
						<Loader size="xs" />
						<Text size="xs" c="dimmed">
							{isEn ? 'Loading dependencies…' : '加载依赖关系中…'}
						</Text>
					</Group>
				) : (
					<Text size="xs" c={graph.error ? 'red' : 'dimmed'}>
						{graph.error ?? (isEn ? 'No dependency graph data' : '暂无依赖图数据')}
					</Text>
				)}
				{!graph.detail ? <PluginProvidedCapability control={providerPolicy} /> : null}
				{graph.detail && graph.error ? (
					<Text size="xs" c="yellow">
						{isEn
							? `Refresh failed, showing previous data: ${graph.error}`
							: `刷新失败，当前显示上一次成功读取的数据：${graph.error}`}
					</Text>
				) : null}
				{graph.detail && controls.error ? (
					<Text size="xs" c="yellow">
						{isEn
							? `Failed to load providers; relations remain visible: ${controls.error}`
							: `候选实现读取失败，关系仍可查看：${controls.error}`}
					</Text>
				) : null}
			</Stack>
		</Paper>
	)
}

type DependencyControls = ReturnType<typeof usePluginDependencyControls>

function DependencyImplementationControl({
	row,
	controls,
}: {
	row: import('../../../../runtime').PluginConsumerRequirementState
	controls: DependencyControls
}) {
	const consumerOverridePending = controls.isConsumerOverridePending(row.requirement)
	const createPending = controls.isCreateForkPending(row.requirement)
	const selection = buildConsumerOverrideSelection(row)
	const forkOptions = row.options.filter(
		(
			option,
		): option is typeof option & {
			address: Extract<typeof option.address, { variant: 'fork' }>
		} => option.address.variant === 'fork',
	)

	const createFork = () => {
		const base =
			row.options.find((option) => option.address.variant === 'default') ?? row.options[0]
		if (!base) return
		let forkId = ''
		let configText = ''
		openConfirmModal({
			title: '创建并选择 Fork',
			children: (
				<Box>
					<Text size="sm" c="dimmed">
						从 {base.displayName} 创建当前依赖专用的独立实例；选择后由依赖关系按需启动。
					</Text>
					<TextInput
						autoFocus
						mt="sm"
						label="forkId"
						placeholder="例如：worker-1"
						onChange={(event) => {
							forkId = event.currentTarget.value
						}}
						styles={{ input: { fontFamily: 'var(--mantine-font-monospace)' } }}
					/>
					<Textarea
						mt="sm"
						label="初始配置（YAML，可选）"
						autosize
						minRows={2}
						onChange={(event) => {
							configText = event.currentTarget.value
						}}
					/>
				</Box>
			),
			labels: { confirm: '创建并选择', cancel: '取消' },
			onConfirm: () => {
				void (async () => {
					try {
						const normalized = forkId.trim()
						if (!normalized) throw new Error('forkId 不能为空')
						let config: Readonly<Record<string, unknown>> | undefined
						if (configText.trim()) {
							const { parseConfigYaml } = await import('@pluxel/host/config-yaml')
							config = parseConfigYaml(configText)
						}
						const result = await controls.createFork(
							base.address,
							normalized,
							row.requirement,
							config,
						)
						if (result.ok === false) throw new Error(result.error || result.code || '创建失败')
						const deferred = result.status === 'deferred'
						notifyAndRecord({
							title: 'Fork 已创建并选择',
							message: deferred
								? `${base.displayName} / ${normalized}；当前未运行，将由依赖关系按需启动。`
								: `${base.displayName} / ${normalized}`,
							color: 'green',
						})
					} catch (error) {
						notifyAndRecord({
							title: '创建 Fork 失败',
							message: runtimeErrorMessage(error, '操作失败'),
							color: 'red',
						})
					}
				})()
			},
		})
	}

	const locale = useOptionalAppLocale()
	const isEn = locale === 'en'
	const overridePolicy = controls.overridePolicy(row.requirement)
	return (
		<Stack gap={5}>
			<Group gap={5} wrap="nowrap" align="flex-end">
				<Select
					size="xs"
					aria-label={
						isEn
							? `Select ${row.requirement.exportName} provider for this plugin`
							: `设置当前插件的 ${row.requirement.exportName} 实现`
					}
					label={isEn ? 'Provider' : '依赖实现'}
					data={selection.data}
					value={selection.value}
					description={describePluginPolicyTarget(overridePolicy, locale)}
					styles={{
						root: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 6 },
						description: { maxWidth: '100%', overflowWrap: 'anywhere' },
						wrapper: { flexBasis: '100%', minWidth: 0 },
					}}
					disabled={consumerOverridePending || createPending || !overridePolicy?.canWrite}
					searchable
					allowDeselect={false}
					comboboxProps={{ withinPortal: true }}
					style={{ flex: 1, minWidth: 0 }}
					nothingFoundMessage={m['common.noOptions']({}, { locale })}
					onChange={(value) => {
						if (!value) return
						const provider = selection.providerFor(value)
						if (provider === undefined) return
						void (async () => {
							try {
								const result = await controls.setConsumerOverride(row.requirement, provider)
								if (result.ok === false) throw new Error(result.error || result.code || '操作失败')
								notifyAndRecord({
									title: '当前插件的依赖实现已更新',
									message: provider
										? providerAddressDisplayName(provider, row.options)
										: selection.data[0].label,
									color: 'green',
								})
							} catch (error) {
								notifyAndRecord({
									title: '更新依赖实现失败',
									message: runtimeErrorMessage(error, '操作失败'),
									color: 'red',
								})
							}
						})()
					}}
				/>
				<Tooltip label="从现有实现创建 Fork" withArrow>
					<ActionIcon
						size="sm"
						variant="light"
						disabled={
							consumerOverridePending ||
							createPending ||
							row.options.length === 0 ||
							!overridePolicy?.canWrite
						}
						onClick={createFork}
						aria-label={`为 ${row.requirement.exportName} 创建 Fork`}
					>
						{createPending ? <Loader size={12} /> : <IconPlus size={14} />}
					</ActionIcon>
				</Tooltip>
			</Group>

			{forkOptions.length > 0 ? (
				<Group gap={5} wrap="wrap">
					{forkOptions.map((option) => {
						const removePending = controls.isRemoveForkPending(option.address)
						return (
							<Group key={pluginNodeIndexKey(option.address)} gap={3} wrap="nowrap">
								<Badge variant="outline" color="gray" radius="sm" size="xs">
									{option.address.forkId}
								</Badge>
								<Tooltip
									label={`删除此 Fork · ${describePluginPolicyTarget(controls.forkPolicy(option.address))}`}
									withArrow
								>
									<ActionIcon
										size="xs"
										variant="subtle"
										color="red"
										disabled={removePending || !controls.canRemoveFork(option.address)}
										onClick={() => {
											openConfirmModal({
												title: '删除 Fork',
												children: (
													<Text size="sm" title={formatPluginNodeReference(option.address)}>
														将删除 {option.displayName} / {option.address.forkId}{' '}
														的运行时意图、配置与日志覆盖； 业务数据不会被清理。
													</Text>
												),
												labels: { confirm: '删除', cancel: '取消' },
												confirmProps: { color: 'red' },
												onConfirm: () => {
													void (async () => {
														try {
															const result = await controls.removeFork(option.address)
															if (result.ok === false) {
																const detail =
																	result.code === 'fork_referenced'
																		? `仍被 ${result.references.length} 个依赖覆盖引用，请先清除引用。`
																		: result.error
																throw new Error(detail)
															}
															notifyAndRecord({
																title:
																	result.status === 'already-absent'
																		? 'Fork 已不存在'
																		: result.status === 'removed-with-lifecycle-issues'
																			? 'Fork 已删除，但停止阶段存在问题'
																			: 'Fork 已删除',
																message: `${option.displayName} / ${option.address.forkId}`,
																color:
																	result.status === 'removed-with-lifecycle-issues'
																		? 'yellow'
																		: 'green',
															})
														} catch (error) {
															notifyAndRecord({
																title: '删除 Fork 失败',
																message: runtimeErrorMessage(error, '操作失败'),
																color: 'red',
															})
														}
													})()
												},
											})
										}}
									>
										{removePending ? <Loader size={10} /> : <IconTrash size={12} />}
									</ActionIcon>
								</Tooltip>
							</Group>
						)
					})}
				</Group>
			) : null}
		</Stack>
	)
}
