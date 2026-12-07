import {
	Alert,
	Badge,
	Button,
	Card,
	Code,
	Group,
	Image,
	Loader,
	Paper,
	Select,
	SimpleGrid,
	Stack,
	Table,
	Text,
	TextInput,
	Title,
} from '@mantine/core'
import { WorkbenchMantineProvider } from '@pluxel/workbench/mantine'
import type { WorkbenchHostFacade } from '@pluxel/workbench/react'
import { useEffect, useMemo, useState } from 'react'
import {
	SHOWCASE_ENGINES,
	type ShowcaseArtifact,
	type ShowcaseRendererKind,
} from '../ReportStudio.contracts'
import {
	clearPreviewCache,
	generateReport,
	probeOutbound,
	reportStudioSnapshot,
	studioScope,
} from './studio.scope'

const INSPECTION_SURFACES = Object.freeze([
	['Catalog + lifecycle', 'Plugins'],
	['Providers + S3 buckets', 'Dependencies'],
	['Report settings', 'Config'],
	['Report Studio logs', 'Logs'],
] as const)

const ENGINE_LABELS: Record<ShowcaseRendererKind, string> = {
	echarts: 'ECharts · chart',
	canvas: 'Canvas · native drawing',
	takumi: 'Takumi · Worker JSX',
	heroui: 'HeroUI v3 · Worker card',
	markdown: 'Markdown · Typst math',
	typst: 'Typst · typeset document',
}

const SHOWCASE_ROUTES = Object.freeze([
	'GET /showcase/status',
	'POST /showcase/generate/:engine/:title',
	'GET /showcase/artifacts/:id',
	'GET /showcase/metrics',
] as const)

function ReportStudio() {
	const { host } = studioScope.useWorkbench()
	return (
		<WorkbenchMantineProvider colorScheme={host.colorScheme}>
			<ReportStudioContent host={host} />
		</WorkbenchMantineProvider>
	)
}

function ReportStudioContent({ host }: Readonly<{ host: WorkbenchHostFacade }>) {
	const [title, setTitle] = useState('Pluxel architecture in practice')
	const [engine, setEngine] = useState<ShowcaseRendererKind>('echarts')
	const [error, setError] = useState<string>()
	const [preview, setPreview] = useState<ShowcaseArtifact>()
	const [demoDirty, setDemoDirty] = useState(false)
	const [customTabTitle, setCustomTabTitle] = useState(false)

	useEffect(() => {
		host.document?.setDirty(demoDirty)
		return () => host.document?.setDirty(false)
	}, [host.document, demoDirty])
	const snapshotQuery = reportStudioSnapshot.useQuery()
	const generateMutation = generateReport.useMutation()
	const probeMutation = probeOutbound.useMutation()
	const clearMutation = clearPreviewCache.useMutation()
	const busy = generateMutation.isPending
		? 'generate'
		: probeMutation.isPending
			? 'probe'
			: clearMutation.isPending
				? 'clear'
				: undefined

	const snapshot = snapshotQuery.data
	const newest = snapshot?.artifacts.at(-1)
	const activePreview = preview ?? newest
	const providers = useMemo<readonly (readonly [string, string])[]>(
		() =>
			snapshot
				? ([
						...Object.entries(snapshot.renderingProviders).map(
							([key, value]) => [ENGINE_LABELS[key as ShowcaseRendererKind], value] as const,
						),
						['Cache', snapshot.cacheProvider],
						['Rates owner', snapshot.ratesProvider],
						['S3 provider', snapshot.storageProvider],
					] as const)
				: [],
		[snapshot],
	)

	const generate = async () => {
		setError(undefined)
		try {
			const artifact = await generateMutation.mutateAsync({ title, engine })
			setPreview(artifact)
			host.notify({
				title: 'Report generated',
				message: `${artifact.engine} · ${artifact.byteLength} bytes`,
			})
		} catch (caught) {
			setError(messageOf(caught))
		}
	}

	const probe = async () => {
		setError(undefined)
		try {
			const result = await probeMutation.mutateAsync()
			if (!result?.ok) setError(result?.message ?? 'Outbound probe failed')
		} catch (caught) {
			setError(messageOf(caught))
		}
	}

	const clear = async () => {
		setError(undefined)
		try {
			const stats = await clearMutation.mutateAsync()
			host.notify({ title: 'Preview cache cleared', message: `${stats.entries} entries remain` })
		} catch (caught) {
			setError(messageOf(caught))
		}
	}

	if (snapshotQuery.status === 'pending') return <Loader size="sm" />
	if (snapshot === undefined) return <Alert color="red">{messageOf(snapshotQuery.error)}</Alert>

	return (
		<Stack gap="lg" p="lg">
			<div>
				<Badge variant="light" color="teal">
					LIVE COMPOSITION
				</Badge>
				<Title order={2} mt="xs">
					Pluxel Architecture Lab
				</Title>
				<Text c="dimmed" maw={820}>
					一次生成会经过 Rates、Cache、所选渲染引擎、两个具名 S3 bucket、OTel 和 Workbench
					observer。 在一个应用插件中比较图表、Canvas、React JSX、HeroUI 卡片、Markdown 与 Typst。
				</Text>
			</div>

			{snapshotQuery.status === 'error' ? (
				<Alert color="red">{messageOf(snapshotQuery.error)}</Alert>
			) : null}
			{error ? <Alert color="red">{error}</Alert> : null}

			<SimpleGrid cols={{ base: 1, md: 2 }}>
				<Paper withBorder p="md" radius="md">
					<Stack gap="sm">
						<Title order={4}>Generate a report</Title>
						<Select
							label="Rendering engine"
							data={SHOWCASE_ENGINES.map((value) => ({ value, label: ENGINE_LABELS[value] }))}
							value={engine}
							allowDeselect={false}
							disabled={busy !== undefined}
							onChange={(value) => {
								if (value) setEngine(value as ShowcaseRendererKind)
							}}
						/>
						<TextInput
							label="Report title"
							value={title}
							maxLength={80}
							disabled={busy !== undefined}
							onChange={(event) => setTitle(event.currentTarget.value)}
						/>
						<Group>
							<Button
								loading={busy === 'generate'}
								disabled={busy !== undefined}
								onClick={() => void generate()}
							>
								Render + publish
							</Button>
							<Button
								variant="light"
								loading={busy === 'probe'}
								disabled={busy !== undefined}
								onClick={() => void probe()}
							>
								Probe outbound HTTP
							</Button>
							<Button
								variant="subtle"
								loading={busy === 'clear'}
								disabled={busy !== undefined}
								onClick={() => void clear()}
							>
								Clear cache
							</Button>
						</Group>
						{snapshot.lastOutbound ? (
							<Group gap="xs">
								<Badge color={snapshot.lastOutbound.ok ? 'teal' : 'red'} variant="light">
									Outbound {snapshot.lastOutbound.status ?? 'failed'}
								</Badge>
								<Text size="xs" c="dimmed">
									{snapshot.lastOutbound.message}
								</Text>
							</Group>
						) : null}
						<Text size="xs" c="dimmed">
							每次请求显式选择引擎；同一引擎与标题会复用缓存。Takumi 和 HeroUI JSX 模板在共享 Worker
							内执行；Markdown 报告包含 Typst 行内与块级公式。
						</Text>
					</Stack>
				</Paper>

				<Card withBorder radius="md" padding="md">
					<Title order={4}>Generated preview</Title>
					{activePreview ? (
						<Stack gap="xs" mt="sm">
							<Image src={artifactUrl(activePreview.id)} alt={activePreview.title} radius="sm" />
							<Group gap="xs">
								<Badge>{activePreview.engine}</Badge>
								<Badge color={activePreview.cacheHit ? 'teal' : 'blue'}>
									{activePreview.cacheHit ? 'cache hit' : 'fresh render'}
								</Badge>
								<Text size="xs" c="dimmed">
									{activePreview.byteLength.toLocaleString()} bytes
								</Text>
							</Group>
							<Code>{activePreview.objectKey}</Code>
						</Stack>
					) : (
						<Text c="dimmed" size="sm" mt="sm">
							Generate the first preview to exercise the graph.
						</Text>
					)}
				</Card>
			</SimpleGrid>

			<SimpleGrid cols={{ base: 1, md: 3 }}>
				<Metric label="Cache entries" value={snapshot.cache.entries} />
				<Metric label="Cache hits" value={snapshot.cache.localHits + snapshot.cache.backendHits} />
				<Metric
					label="Rate remaining"
					value={snapshot.lastRateDecision?.remaining ?? 'not sampled'}
				/>
			</SimpleGrid>

			<SimpleGrid cols={{ base: 1, lg: 2 }}>
				<Paper withBorder p="md" radius="md">
					<Title order={4} mb="sm">
						Active implementations
					</Title>
					<Table withTableBorder withRowBorders={false} style={{ tableLayout: 'fixed' }}>
						<Table.Tbody>
							{providers.map(([label, value]) => (
								<Table.Tr key={label}>
									<Table.Td w="35%">{label}</Table.Td>
									<Table.Td>
										<Code style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{value}</Code>
									</Table.Td>
								</Table.Tr>
							))}
						</Table.Tbody>
					</Table>
				</Paper>

				<Paper withBorder p="md" radius="md">
					<Title order={4}>Inspect in Workbench</Title>
					<Stack gap="xs" mt="sm">
						{INSPECTION_SURFACES.map(([label, location]) => (
							<Group key={label} justify="space-between">
								<Text size="sm">{label}</Text>
								<Badge variant="outline" color="gray">
									{location}
								</Badge>
							</Group>
						))}
					</Stack>
					<Title order={5} mt="lg">
						Workbench host &amp; panels demo
					</Title>
					<Text size="xs" c="dimmed" mt={4}>
						Open the right inspector → Extensions to dock this plugin&apos;s left (操作指南), right
						(渲染状态), and bottom (最近产物) panels into FlexLayout borders.
					</Text>
					<Group gap="xs" mt="xs" wrap="wrap">
						<Button
							size="compact-xs"
							variant={demoDirty ? 'filled' : 'default'}
							color={demoDirty ? 'yellow' : undefined}
							onClick={() => setDemoDirty((value) => !value)}
						>
							{demoDirty ? 'Clear dirty dot' : 'Toggle dirty dot'}
						</Button>
						<Button
							size="compact-xs"
							variant="default"
							onClick={() => {
								const next = !customTabTitle
								setCustomTabTitle(next)
								host.document?.setTitle({
									title: next ? 'Architecture Lab · Live' : 'Pluxel Architecture Lab',
									meta: next ? 'Custom document meta' : undefined,
								})
							}}
						>
							{customTabTitle ? 'Reset tab title' : 'Update tab title'}
						</Button>
						<Button
							size="compact-xs"
							variant="default"
							onClick={() => {
								void host
									.confirm({
										title: 'Workbench confirm demo',
										message: 'Confirm invoking a host notification from a federated View?',
									})
									.then((accepted): undefined => {
										host.notify({
											title: accepted ? 'Confirmed' : 'Cancelled',
											message: accepted
												? 'Host confirm + notify round-trip succeeded.'
												: 'Confirmation dialog was dismissed.',
											tone: accepted ? 'success' : 'info',
										})
										return undefined
									})
							}}
						>
							Confirm + notify
						</Button>
					</Group>
					<Title order={5} mt="lg">
						HTTP + metrics
					</Title>
					<Group gap="xs" mt="xs">
						{SHOWCASE_ROUTES.map((route) => (
							<Code key={route} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
								{route}
							</Code>
						))}
					</Group>
					<Text size="xs" c="dimmed" mt="sm">
						The Report Studio node publishes showcase.report.generate for rendering reports and
						showcase.cache.clear for clearing the preview cache.
					</Text>
				</Paper>
			</SimpleGrid>
		</Stack>
	)
}

export default studioScope.render(ReportStudio)

function Metric({ label, value }: { label: string; value: string | number }) {
	return (
		<Card withBorder radius="md">
			<Text size="xs" tt="uppercase" c="dimmed" fw={700}>
				{label}
			</Text>
			<Text size="xl" fw={700} mt={4}>
				{value}
			</Text>
		</Card>
	)
}

function artifactUrl(id: string): string {
	return `/showcase/artifacts/${encodeURIComponent(id)}`
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
