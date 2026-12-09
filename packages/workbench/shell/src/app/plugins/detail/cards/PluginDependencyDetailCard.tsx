import {
	ActionIcon,
	Badge,
	Button,
	Group,
	Loader,
	Modal,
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
import { IconPlus, IconTopologyStar3, IconTrash } from '@tabler/icons-react'
import { useState, type ElementType, type ReactNode } from 'react'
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
import { RefreshAction } from '../../../workbench/RefreshAction'
import { buildPluginGraphEdgeHref } from '../../../plugin-graph/pluginGraphRoute'
import {
	buildConsumerOverrideSelection,
	isConsumerOverrideConfigurable,
	providerAddressDisplayName,
	usePluginDependencyControls,
} from '../usePluginDependencyControls'
import { runtimeErrorMessage } from '../../../../runtime'
import { notifyAndRecord } from '../../../notifications/notifyBridge'
import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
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
	const canonicalEdge = `${formatPluginNodeReference(edge.consumer)} → ${formatPluginDefinitionReference(edge.requirement)}`
	return (
		<Tooltip
			label={m['plugin.locateInDependencyGraph2']({ canonicalEdge }, { locale })}
			openDelay={300}
		>
			<LinkComponent
				to={buildPluginGraphEdgeHref(edge.consumer, edge.requirement)}
				className="plx-pluginDependencyDetail__graphLink"
				aria-label={m['plugin.locateInDependencyGraph']({ label }, { locale })}
			>
				<IconTopologyStar3 size={14} stroke={1.8} aria-hidden="true" />
			</LinkComponent>
		</Tooltip>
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
			title={m['plugin.optionalIntegrations']({}, { locale })}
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
	const status = dependent.consumer.status
	const badges: RelationBadge[] = [
		{
			label:
				dependent.edge.mode === 'required'
					? m['plugin.required']({}, { locale })
					: m['plugin.optional']({}, { locale }),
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
	const { effective, inactive } = detail.dependents
	const summary = [
		effective.length > 0 ? m['plugin.active']({ count: effective.length }, { locale }) : null,
		inactive.length > 0 ? m['plugin.inactive']({ count: inactive.length }, { locale }) : null,
	]
		.filter((part): part is NonNullable<typeof part> => part !== null)
		.join(' · ')
	const dependents = [...effective, ...inactive]
	return (
		<RelationSection
			title={m['graph.dependents']({}, { locale })}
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
			aria-label={m['plugin.dependencies']({}, { locale })}
			withBorder
			p="xs"
			bg="var(--plx-raised)"
			miw={0}
		>
			<Stack gap="xs" miw={0}>
				<Group gap={6}>
					<Text component="h2" size="sm" fw={600} m={0}>
						{m['plugin.dependencies']({}, { locale })}
					</Text>
					<RefreshAction
						size="sm"
						variant="subtle"
						iconSize={14}
						loading={loading}
						label={m['plugin.refreshDependencies']({}, { locale })}
						onClick={() => void controls.refresh()}
					/>
					{graph.isStale ? (
						<Badge variant="outline" color="yellow" size="xs">
							{m['graph.stale']({}, { locale })}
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
							{m['plugin.loadingDependencies']({}, { locale })}
						</Text>
					</Group>
				) : (
					<Text size="xs" c={graph.error ? 'red' : 'dimmed'}>
						{graph.error ?? m['plugin.noDependencyGraphData']({}, { locale })}
					</Text>
				)}
				{!graph.detail ? <PluginProvidedCapability control={providerPolicy} /> : null}
				{graph.detail && graph.error ? (
					<Text size="xs" c="yellow">
						{m['plugin.refreshFailedShowingPreviousData']({ error: graph.error }, { locale })}
					</Text>
				) : null}
				{graph.detail && controls.error ? (
					<Text size="xs" c="yellow">
						{m['plugin.failedToLoadProvidersRelations']({ error: controls.error }, { locale })}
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
	const locale = useOptionalAppLocale()
	const opts = { locale }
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
	const baseOption =
		row.options.find((option) => option.address.variant === 'default') ?? row.options[0]

	const [forkModalOpen, setForkModalOpen] = useState(false)
	const [forkId, setForkId] = useState('')
	const [configText, setConfigText] = useState('')
	const [forkError, setForkError] = useState<string | null>(null)
	const [submittingFork, setSubmittingFork] = useState(false)

	const openCreateForkModal = () => {
		if (!baseOption) return
		setForkId('')
		setConfigText('')
		setForkError(null)
		setForkModalOpen(true)
	}

	const submitCreateFork = async () => {
		if (!baseOption || submittingFork) return
		const normalized = forkId.trim()
		if (!normalized) {
			setForkError(m['plugin.forkIdRequired']({}, opts))
			return
		}
		setSubmittingFork(true)
		setForkError(null)
		try {
			let config: Readonly<Record<string, unknown>> | undefined
			if (configText.trim()) {
				const { parseConfigYaml } = await import('@pluxel/host/config-yaml')
				config = parseConfigYaml(configText)
			}
			const result = await controls.createFork(
				baseOption.address,
				normalized,
				row.requirement,
				config,
			)
			if (result.ok === false) {
				throw new Error(result.error || result.code || m['common.operationFailed']({}, opts))
			}
			const deferred = result.status === 'deferred'
			setForkModalOpen(false)
			notifyAndRecord({
				title: m['plugin.forkCreatedTitle']({}, opts),
				message: deferred
					? m['plugin.forkCreatedDeferred'](
							{ base: baseOption.displayName, forkId: normalized },
							opts,
						)
					: `${baseOption.displayName} / ${normalized}`,
				color: 'green',
			})
		} catch (error) {
			setForkError(runtimeErrorMessage(error, m['common.operationFailed']({}, opts)))
		} finally {
			setSubmittingFork(false)
		}
	}

	const overridePolicy = controls.overridePolicy(row.requirement)
	return (
		<Stack gap={5}>
			<Group gap={5} wrap="nowrap" align="flex-end">
				<Select
					size="xs"
					aria-label={m['plugin.selectProviderForThisPlugin'](
						{ exportName: row.requirement.exportName },
						opts,
					)}
					label={m['plugin.provider']({}, opts)}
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
					nothingFoundMessage={m['common.noOptions']({}, opts)}
					onChange={(value) => {
						if (!value) return
						const provider = selection.providerFor(value)
						if (provider === undefined) return
						void (async () => {
							try {
								const result = await controls.setConsumerOverride(row.requirement, provider)
								if (result.ok === false)
									throw new Error(
										result.error || result.code || m['common.operationFailed']({}, opts),
									)
								notifyAndRecord({
									title: m['plugin.providerUpdatedTitle']({}, opts),
									message: provider
										? providerAddressDisplayName(provider, row.options)
										: selection.data[0].label,
									color: 'green',
								})
							} catch (error) {
								notifyAndRecord({
									title: m['plugin.providerUpdateFailedTitle']({}, opts),
									message: runtimeErrorMessage(error, m['common.operationFailed']({}, opts)),
									color: 'red',
								})
							}
						})()
					}}
				/>
				<Tooltip label={m['plugin.forkCreateTooltip']({}, opts)} withArrow>
					<ActionIcon
						size="sm"
						variant="light"
						disabled={
							consumerOverridePending ||
							createPending ||
							row.options.length === 0 ||
							!overridePolicy?.canWrite
						}
						onClick={openCreateForkModal}
						aria-label={m['plugin.forkCreateAria'](
							{ exportName: row.requirement.exportName },
							opts,
						)}
					>
						{createPending ? <Loader size={12} /> : <IconPlus size={14} />}
					</ActionIcon>
				</Tooltip>
			</Group>

			{baseOption ? (
				<Modal
					opened={forkModalOpen}
					onClose={() => {
						if (!submittingFork) setForkModalOpen(false)
					}}
					title={m['plugin.forkCreateTitle']({}, opts)}
					centered
				>
					<form
						onSubmit={(event) => {
							event.preventDefault()
							void submitCreateFork()
						}}
					>
						<Stack gap="sm">
							<Text size="sm" c="dimmed">
								{m['plugin.forkCreateDesc']({ base: baseOption.displayName }, opts)}
							</Text>
							<TextInput
								autoFocus
								label="forkId"
								placeholder={m['plugin.forkIdPlaceholder']({}, opts)}
								value={forkId}
								error={forkError && !forkId.trim() ? forkError : undefined}
								onChange={(event) => {
									setForkId(event.currentTarget.value)
									if (forkError) setForkError(null)
								}}
								styles={{ input: { fontFamily: 'var(--mantine-font-monospace)' } }}
							/>
							<Textarea
								label={m['plugin.forkInitialConfigLabel']({}, opts)}
								autosize
								minRows={2}
								value={configText}
								onChange={(event) => {
									setConfigText(event.currentTarget.value)
									if (forkError) setForkError(null)
								}}
							/>
							{forkError && forkId.trim() ? (
								<Text size="xs" c="red" role="alert">
									{forkError}
								</Text>
							) : null}
							<Group justify="flex-end" gap="xs">
								<Button
									type="button"
									size="xs"
									variant="default"
									disabled={submittingFork}
									onClick={() => setForkModalOpen(false)}
								>
									{m['actions.cancel']({}, opts)}
								</Button>
								<Button type="submit" size="xs" loading={submittingFork}>
									{m['plugin.forkCreateConfirm']({}, opts)}
								</Button>
							</Group>
						</Stack>
					</form>
				</Modal>
			) : null}

			{forkOptions.length > 0 ? (
				<Group gap={5} wrap="wrap">
					{forkOptions.map((option) => {
						const removePending = controls.isRemoveForkPending(option.address)
						const policySummary = describePluginPolicyTarget(
							controls.forkPolicy(option.address),
							locale,
						)
						return (
							<Group key={pluginNodeIndexKey(option.address)} gap={3} wrap="nowrap">
								<Badge variant="outline" color="gray" radius="sm" size="xs">
									{option.address.forkId}
								</Badge>
								<Tooltip
									label={m['plugin.forkDeleteTooltip']({ policy: policySummary }, opts)}
									withArrow
								>
									<ActionIcon
										size="xs"
										variant="subtle"
										color="red"
										aria-label={m['plugin.forkDeleteTitle']({}, opts)}
										disabled={removePending || !controls.canRemoveFork(option.address)}
										onClick={() => {
											openConfirmModal({
												title: m['plugin.forkDeleteTitle']({}, opts),
												children: (
													<Text size="sm" title={formatPluginNodeReference(option.address)}>
														{m['plugin.forkDeleteBody'](
															{
																displayName: option.displayName,
																forkId: option.address.forkId,
															},
															opts,
														)}
													</Text>
												),
												labels: {
													confirm: m['common.delete']({}, opts),
													cancel: m['actions.cancel']({}, opts),
												},
												confirmProps: { color: 'red' },
												onConfirm: () => {
													void (async () => {
														try {
															const result = await controls.removeFork(option.address)
															if (result.ok === false) {
																const detail =
																	result.code === 'fork_referenced'
																		? m['plugin.forkDeleteReferenced'](
																				{ count: result.references.length },
																				opts,
																			)
																		: result.error
																throw new Error(detail)
															}
															notifyAndRecord({
																title:
																	result.status === 'already-absent'
																		? m['plugin.forkDeletedAbsent']({}, opts)
																		: result.status === 'removed-with-lifecycle-issues'
																			? m['plugin.forkDeletedWithIssues']({}, opts)
																			: m['plugin.forkDeleted']({}, opts),
																message: `${option.displayName} / ${option.address.forkId}`,
																color:
																	result.status === 'removed-with-lifecycle-issues'
																		? 'yellow'
																		: 'green',
															})
														} catch (error) {
															notifyAndRecord({
																title: m['plugin.forkDeleteFailed']({}, opts),
																message: runtimeErrorMessage(
																	error,
																	m['common.operationFailed']({}, opts),
																),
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
