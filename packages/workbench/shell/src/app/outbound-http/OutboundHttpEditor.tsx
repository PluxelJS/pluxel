import { m, type Locale } from '#i18n'
import {
	Alert,
	Button,
	Code,
	Divider,
	Group,
	NumberInput,
	Select,
	SimpleGrid,
	Stack,
	Text,
	Textarea,
	TextInput,
} from '@mantine/core'
import { OutboundHttpRevisionConflictError } from '@pluxel/services/management/client'
import type {
	ManagedOutboundHttpSnapshot,
	OutboundHttpSettings,
	OutboundHttpSnapshot,
} from '@pluxel/services/management/protocol'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { runtimeErrorMessage, useRuntimeManagementClient } from '../../runtime'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'
import { managementQueryKeys, refetchManagementQuery } from '../managementQuery'
import { useOptionalWorkbenchDocument } from '../workbench/document'
import { useOptionalWorkspaceSession } from '../workbench/workspaceContext'
import {
	outboundHttpFormValues,
	readOutboundHttpForm,
	type OutboundHttpFormValues,
} from './settingsForm'

type Draft = Readonly<{ revision: number; changes: Partial<OutboundHttpFormValues> }>
type SaveInput = Readonly<{ revision: number; settings: OutboundHttpSettings | null }>
type Feedback = Readonly<{ color: 'red' | 'yellow' | 'green'; title: string; message?: string }>

const wrapText = { overflowWrap: 'anywhere' } as const
const appliedFieldStyles = {
	root: {
		display: 'flex',
		flexWrap: 'wrap',
		alignItems: 'baseline',
		columnGap: 'var(--mantine-spacing-xs)',
	},
	description: { flex: '1 1 16rem', minWidth: 0, ...wrapText },
	wrapper: { flexBasis: '100%', minWidth: 0 },
	error: { flexBasis: '100%' },
} as const

function describeOrigins(origins: readonly string[] | undefined, locale: Locale) {
	const opts = { locale }
	if (origins === undefined) return m['outbound.editor.originsAll']({}, opts)
	return origins.length > 0
		? origins.join(locale === 'en' ? ', ' : '、')
		: m['outbound.editor.originsDeny']({}, opts)
}

function describeTimeout(value: number, locale: Locale) {
	return value === 0
		? m['outbound.editor.timeoutUnlimited']({}, { locale })
		: `${value.toLocaleString(locale)} ms`
}

function AppliedValue({
	children,
	source,
	prefix,
}: {
	children: ReactNode
	source?: string
	prefix: string
}) {
	return (
		<>
			{prefix}
			<Text component="span" inherit c="var(--mantine-color-text)">
				{children}
			</Text>
			{source && ` · ${source}`}
		</>
	)
}

export function OutboundHttpEditor({ snapshot }: { snapshot: ManagedOutboundHttpSnapshot }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const isEn = locale === 'en'
	const management = useRuntimeManagementClient()
	const queryClient = useQueryClient()
	const document = useOptionalWorkbenchDocument()
	const workspace = useOptionalWorkspaceSession()
	const { owner, settings: savedSettings, effective, limits } = snapshot
	const queryKey = managementQueryKeys.outboundHttpScope(owner)
	const queryFamily = managementQueryKeys.outboundHttp()
	const [draft, setDraftState] = useState<Draft>()
	const draftRef = useRef<Draft>(undefined)
	const [feedback, setFeedback] = useState<Feedback>()
	const pending = useRef(false)
	const revision = useRef(0)

	const setDraft = (value: Draft | undefined) => {
		draftRef.current = value
		revision.current++
		setDraftState(value)
	}
	const baseline = outboundHttpFormValues(savedSettings)
	const form = { ...baseline, ...draft?.changes }
	const edit = <K extends keyof OutboundHttpFormValues>(
		key: K,
		value: OutboundHttpFormValues[K],
	) => {
		const current = draftRef.current
		const changes = { ...current?.changes, [key]: value }
		if (JSON.stringify(value) === JSON.stringify(baseline[key])) delete changes[key]
		setDraft(
			Object.keys(changes).length > 0
				? { revision: current?.revision ?? snapshot.revision, changes }
				: undefined,
		)
		setFeedback(undefined)
	}

	const mutation = useMutation({
		scope: { id: 'management:outbound-http' },
		mutationFn: async ({ revision: expected, settings }: SaveInput) => {
			await queryClient.cancelQueries({ queryKey: queryFamily })
			return management.outboundHttp.save(owner, expected, settings)
		},
		onSuccess: async ({ snapshot: applied, cleanupError }) => {
			await queryClient.cancelQueries({ queryKey: queryFamily })
			queryClient.setQueryData<OutboundHttpSnapshot>(queryKey, (current) =>
				current && (!current.managed || current.revision > applied.revision) ? current : applied,
			)
			setDraft(undefined)
			setFeedback(
				cleanupError
					? {
							color: 'yellow',
							title: m['outbound.editor.savedCleanupWarn']({}, opts),
							message: cleanupError,
						}
					: { color: 'green', title: m['outbound.editor.savedTitle']({}, opts) },
			)
			await queryClient.invalidateQueries({ queryKey: queryFamily })
		},
		onError: async (error) => {
			await refetchManagementQuery(queryClient, queryKey)
			const refreshed = queryClient.getQueryState<OutboundHttpSnapshot>(queryKey)
			const current = draftRef.current
			if (error instanceof OutboundHttpRevisionConflictError) {
				if (current && refreshed?.status === 'success' && refreshed.data?.managed) {
					setDraft({ ...current, revision: refreshed.data.revision })
				}
				setFeedback({
					color: 'yellow',
					title: m['outbound.editor.conflictTitle']({}, opts),
					message: m['outbound.editor.conflictBody']({}, opts),
				})
			} else {
				setFeedback({
					color: 'red',
					title: m['outbound.editor.saveFailedTitle']({}, opts),
					message: runtimeErrorMessage(error),
				})
			}
		},
	})

	const save = async (reset = false) => {
		const current = draftRef.current
		if (pending.current || (!reset && !current)) return
		const latest = queryClient.getQueryData<OutboundHttpSnapshot>(queryKey) ?? snapshot
		if (!latest.managed) return
		let settings: OutboundHttpSettings | null
		try {
			settings = reset
				? null
				: readOutboundHttpForm({ ...outboundHttpFormValues(latest.settings), ...current?.changes })
		} catch (error) {
			setFeedback({
				color: 'red',
				title: m['outbound.editor.checkInputTitle']({}, opts),
				message: runtimeErrorMessage(error),
			})
			return
		}
		pending.current = true
		revision.current++
		setFeedback(undefined)
		try {
			await mutation.mutateAsync({ revision: current?.revision ?? snapshot.revision, settings })
		} catch {
			// The mutation reads back the authoritative snapshot and keeps the draft.
		} finally {
			pending.current = false
			revision.current++
		}
	}
	const saveRef = useRef(save)
	saveRef.current = save
	const editor = useMemo(
		() => ({
			isWritePending: () => pending.current,
			getState: () => ({
				hasUnsavedChanges: draftRef.current !== undefined,
				token: revision.current,
			}),
			save: () => saveRef.current(),
		}),
		[],
	)
	useEffect(() => {
		if (!document) return
		document.state.editor = editor
		workspace?.notifyContentState()
		return () => {
			if (document.state.editor === editor) document.state.editor = undefined
			workspace?.notifyContentState()
		}
	}, [document, editor, workspace])
	useEffect(() => {
		workspace?.notifyContentState()
	}, [draft, mutation.isPending, workspace])

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault()
		void save()
	}
	const saving = mutation.isPending
	const inherits = owner
		? m['outbound.editor.inheritHost']({}, opts)
		: m['outbound.editor.inheritDeploy']({}, opts)
	const savedScope = owner
		? m['outbound.editor.scopeNode']({}, opts)
		: m['outbound.editor.scopeHost']({}, opts)
	const appliedPrefix = m['outbound.editor.appliedPrefix']({}, opts)
	const headers = Object.entries(effective.headers)

	return (
		<form aria-label={m['outbound.editor.formAria']({}, opts)} onSubmit={submit}>
			<Stack gap="md">
				<SimpleGrid
					type="container"
					cols={{ base: 1, '720px': 2 }}
					spacing="lg"
					verticalSpacing="md"
				>
					<Stack gap="md" miw={0}>
						<Select
							label={m['outbound.editor.targetPolicy']({}, opts)}
							styles={appliedFieldStyles}
							description={
								<AppliedValue
									prefix={appliedPrefix}
									source={
										savedSettings.allowedOrigins === undefined
											? inherits
											: m['outbound.editor.intersectUpper']({}, opts)
									}
								>
									{describeOrigins(effective.allowedOrigins, locale)}
								</AppliedValue>
							}
							data={[
								{ value: 'inherit', label: inherits },
								{ value: 'deny', label: m['outbound.editor.originsDeny']({}, opts) },
								{ value: 'list', label: m['outbound.editor.allowListOption']({}, opts) },
							]}
							value={form.origins.mode}
							allowDeselect={false}
							disabled={saving}
							onChange={(mode) => {
								if (mode === 'inherit' || mode === 'deny' || mode === 'list')
									edit('origins', { ...form.origins, mode })
							}}
						/>
						{form.origins.mode === 'list' && (
							<Textarea
								label={m['outbound.editor.allowedOrigins']({}, opts)}
								description={m['outbound.editor.allowedOriginsDesc']({}, opts)}
								placeholder="https://api.example.com"
								rows={3}
								resize="vertical"
								value={form.origins.text}
								disabled={saving}
								onChange={(event) =>
									edit('origins', { ...form.origins, text: event.currentTarget.value })
								}
							/>
						)}
						<NumberInput
							label={isEn ? 'Attempt timeout (ms)' : '单次尝试超时（毫秒）'}
							styles={appliedFieldStyles}
							description={
								<AppliedValue
									prefix={appliedPrefix}
									source={
										savedSettings.timeoutMs === undefined
											? inherits
											: isEn
												? 'Minimum across layers'
												: '采用各层上限的最小值'
									}
								>
									{describeTimeout(effective.timeoutMs, locale)}
								</AppliedValue>
							}
							placeholder={inherits}
							allowDecimal={false}
							min={1}
							clampBehavior="none"
							hideControls
							value={form.timeoutMs}
							disabled={saving}
							onChange={(value) => edit('timeoutMs', value)}
						/>
					</Stack>
					<Stack gap="md" miw={0}>
						<Select
							label={isEn ? 'Proxy' : '代理'}
							styles={appliedFieldStyles}
							description={
								<AppliedValue
									prefix={appliedPrefix}
									source={
										limits.allowProxyChanges
											? savedSettings.proxyUrl === undefined
												? inherits
												: savedScope
											: isEn
												? 'Locked by host'
												: '由宿主锁定'
									}
								>
									{effective.proxyUrl ?? (isEn ? 'No managed proxy' : '无受管代理')}
								</AppliedValue>
							}
							data={[
								{ value: 'inherit', label: inherits },
								{ value: 'direct', label: isEn ? 'No managed proxy' : '无受管代理' },
								{ value: 'url', label: isEn ? 'Specify proxy URL' : '指定代理地址' },
							]}
							value={form.proxy.mode}
							allowDeselect={false}
							disabled={saving || !limits.allowProxyChanges}
							onChange={(mode) => {
								if (mode === 'inherit' || mode === 'direct' || mode === 'url')
									edit('proxy', { ...form.proxy, mode })
							}}
						/>
						{form.proxy.mode === 'url' && (
							<TextInput
								label={isEn ? 'Proxy URL' : '代理地址'}
								description={
									isEn ? 'Enter a credential-free HTTP(S) origin.' : '填写无凭据的 HTTP(S) origin。'
								}
								placeholder="http://proxy.example.com:8080"
								value={form.proxy.url}
								disabled={saving || !limits.allowProxyChanges}
								onChange={(event) =>
									edit('proxy', { ...form.proxy, url: event.currentTarget.value })
								}
							/>
						)}
						<Textarea
							label={isEn ? 'Default headers' : '默认请求头'}
							description={
								<>
									<AppliedValue prefix={appliedPrefix}>
										{headers.length === 0
											? m['common.none']({}, opts)
											: headers.map(([name, value]) => (
													<span key={name} style={{ display: 'block' }}>
														<Code>{name}</Code> {value}{' '}
														<Text component="span" inherit c="dimmed">
															·{' '}
															{Object.hasOwn(savedSettings.headers ?? {}, name)
																? savedScope
																: inherits}
														</Text>
													</span>
												))}
									</AppliedValue>
									<span style={{ display: 'block' }}>
										{isEn
											? 'One Header: Value per line. Explicit plugin headers take precedence.'
											: '每行填写一个名称和值。插件显式设置的同名头优先。'}
									</span>
								</>
							}
							styles={{ description: wrapText }}
							placeholder="Accept-Language: en-US"
							rows={3}
							resize="vertical"
							value={form.headers}
							disabled={saving}
							onChange={(event) => edit('headers', event.currentTarget.value)}
						/>
					</Stack>
				</SimpleGrid>
				{feedback && (
					<Alert
						color={feedback.color}
						title={feedback.title}
						role={feedback.color === 'green' ? 'status' : 'alert'}
					>
						{feedback.message}
					</Alert>
				)}
				<Divider />
				<Group justify="space-between" gap="sm">
					<Text size="xs" c="dimmed" style={wrapText}>
						{isEn ? 'Deployment limits · ' : '部署上限 · '}
						{limits.allowedOrigins === undefined
							? ''
							: `${describeOrigins(limits.allowedOrigins, locale)} · `}
						{isEn ? 'Timeout' : '超时'} {describeTimeout(limits.timeoutMs, locale)} ·{' '}
						{isEn ? 'Concurrency' : '并发'} {limits.maxConcurrentRequests} ·{' '}
						{isEn ? 'Queue' : '排队'} {limits.maxQueuedRequests}
					</Text>
					<Group gap="xs" ml="auto">
						<Button
							type="button"
							variant="default"
							size="compact-sm"
							disabled={saving || Object.keys(savedSettings).length === 0}
							onClick={() => void save(true)}
						>
							{m['outbound.editor.resetButton']({}, opts)}
						</Button>
						{draft && (
							<Button
								type="button"
								variant="subtle"
								size="compact-sm"
								disabled={saving}
								onClick={() => {
									setDraft(undefined)
									setFeedback(undefined)
								}}
							>
								{isEn ? 'Discard draft' : '放弃草稿'}
							</Button>
						)}
						<Button type="submit" size="compact-sm" disabled={!draft} loading={saving}>
							{isEn ? 'Save & apply' : '保存并应用'}
						</Button>
					</Group>
				</Group>
			</Stack>
		</form>
	)
}
