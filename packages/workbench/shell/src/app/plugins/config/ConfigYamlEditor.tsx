import { m } from '#i18n'
import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	Menu,
	Text,
	Textarea,
	Tooltip,
} from '@mantine/core'
import {
	IconAlertCircle,
	IconCheck,
	IconColumns2,
	IconDeviceFloppy,
	IconInfoCircle,
	IconRestore,
	IconTag,
	IconWand,
} from '@tabler/icons-react'
import { useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { PluginNodeAddress } from '@pluxel/core'
import { useRuntimeManagementClient } from '../../../runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { useOptionalWorkbenchDocument } from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import {
	commitPluginConfig,
	refreshPluginConfig,
	type PluginConfigSection,
	type PluginConfigSnapshot,
} from './usePluginConfig'
import type { YamlCodeEditorHandle } from './YamlCodeEditor'
import {
	mapSchemaErrorsToYamlDiagnostics,
	validateYamlSyntax,
	type YamlDiagnostic,
} from './yamlDiagnostics'

const LazyYamlCodeEditor = lazy(() => import('./YamlCodeEditor'))

type Baseline = { text: string; revision: string; keys: readonly string[] }
type ValidationStatus = 'idle' | 'checking' | 'valid' | 'invalid'

const YAML_TAG_SNIPPETS = [
	{ label: '!!timestamp (UTC Date)', snippet: '!!timestamp 2026-12-01T09:00:00.000Z' },
	{ label: '!bigint (BigInt)', snippet: '!bigint 9007199254740993' },
	{ label: '!undefined (Explicit undefined)', snippet: "!undefined ''" },
	{ label: '!!omap (Ordered Map)', snippet: '!!omap\n  - key: value' },
	{ label: '!!set (Ordered Set)', snippet: '!!set\n  item: null' },
	{ label: '!!binary (Base64 Uint8Array)', snippet: '!!binary SGk=' },
] as const

async function readBaseline(snapshot: PluginConfigSnapshot): Promise<Baseline> {
	const input = snapshot.managedInput ?? {}
	const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
	return {
		text: await stringifyConfigYaml(input),
		revision: snapshot.managedRevision,
		keys: Object.keys(input),
	}
}

const EMPTY_SECTIONS: readonly PluginConfigSection[] = []

export function ConfigYamlEditor({
	owner,
	snapshot,
	sections = EMPTY_SECTIONS,
	onDirtyChange,
	modeControl,
}: {
	owner: PluginNodeAddress
	snapshot: PluginConfigSnapshot
	sections?: readonly PluginConfigSection[]
	onDirtyChange: (dirty: boolean) => void
	modeControl?: ReactNode
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const cache = useQueryClient()
	const document = useOptionalWorkbenchDocument()
	const workspace = useOptionalWorkspaceSession()
	const editorRef = useRef<YamlCodeEditorHandle | null>(null)
	const [baseline, setBaseline] = useState<Baseline>()
	const [draft, setDraft] = useState<string>()
	const [pending, setPending] = useState(false)
	const [conflicted, setConflicted] = useState(false)
	const [message, setMessage] = useState('')
	const [diagnostics, setDiagnostics] = useState<YamlDiagnostic[]>([])
	const [validationStatus, setValidationStatus] = useState<ValidationStatus>('idle')
	const [showEffective, setShowEffective] = useState(false)
	const [effectiveText, setEffectiveText] = useState('')
	const guard = useRef(false)
	const validationSeq = useRef(0)
	const submittedSnapshot = useRef<PluginConfigSnapshot | undefined>(undefined)

	const currentText = draft ?? baseline?.text ?? ''
	const dirty = draft !== undefined && draft !== baseline?.text
	const newerRevision = baseline !== undefined && baseline.revision !== snapshot.managedRevision

	useEffect(() => {
		if (
			dirty ||
			pending ||
			baseline?.revision === snapshot.managedRevision ||
			submittedSnapshot.current === snapshot
		)
			return
		let active = true
		async function refreshBaseline() {
			try {
				const next = await readBaseline(snapshot)
				if (!active) return
				setBaseline(next)
				setDraft(undefined)
				setDiagnostics([])
				setValidationStatus('idle')
			} catch (error) {
				if (active) setMessage(error instanceof Error ? error.message : String(error))
			}
		}
		void refreshBaseline()
		return () => {
			active = false
		}
	}, [baseline?.revision, snapshot, dirty, pending])

	useEffect(() => {
		if (!showEffective) return
		let active = true
		async function loadEffective() {
			try {
				const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
				const formatted = await stringifyConfigYaml(snapshot.effectiveInput ?? {})
				if (active) setEffectiveText(formatted)
			} catch {
				if (active) setEffectiveText('# Failed to serialize effective input')
			}
		}
		void loadEffective()
		return () => {
			active = false
		}
	}, [showEffective, snapshot.effectiveInput])

	// Two-stage live diagnostics: L1 local YAML/Pluxel tags (250ms) -> L2 server schema validate (600ms).
	useEffect(() => {
		if (!baseline) return
		if (!dirty) {
			validationSeq.current++
			setDiagnostics([])
			setValidationStatus('idle')
			return
		}
		const seq = ++validationSeq.current
		let serverTimer: ReturnType<typeof setTimeout> | undefined
		setValidationStatus('checking')

		const syntaxTimer = setTimeout(() => {
			void (async () => {
				const syntax = await validateYamlSyntax(currentText)
				if (validationSeq.current !== seq) return
				if (!syntax.ok) {
					setDiagnostics(syntax.diagnostics)
					setValidationStatus('invalid')
					return
				}

				const validateFn = management.config?.validate
				if (typeof validateFn !== 'function') {
					setDiagnostics([])
					setValidationStatus('valid')
					return
				}

				serverTimer = setTimeout(() => {
					void (async () => {
						try {
							const result = await validateFn(
								owner,
								{
									set: syntax.value,
									remove: baseline.keys.map((key) => [key]),
								},
								{ expectedManagedRevision: baseline.revision },
							)
							if (validationSeq.current !== seq) return
							if (result.ok === false && result.code === 'validation_failed') {
								setDiagnostics(mapSchemaErrorsToYamlDiagnostics(currentText, result.errors))
								setValidationStatus('invalid')
								return
							}
							if (result.ok === false && result.code === 'revision_conflict') {
								setDiagnostics([])
								setValidationStatus('idle')
								return
							}
							setDiagnostics([])
							setValidationStatus('valid')
						} catch {
							if (validationSeq.current === seq) {
								setDiagnostics([])
								setValidationStatus('idle')
							}
						}
					})()
				}, 350)
			})()
		}, 250)

		return () => {
			clearTimeout(syntaxTimer)
			if (serverTimer) clearTimeout(serverTimer)
		}
	}, [baseline, currentText, dirty, management.config, owner])

	const formatYaml = useCallback(async () => {
		if (!baseline || snapshot.readonly || pending) return
		const syntax = await validateYamlSyntax(currentText)
		if (!syntax.ok) {
			setDiagnostics(syntax.diagnostics)
			setValidationStatus('invalid')
			setMessage(syntax.diagnostics[0]?.message ?? 'Invalid YAML')
			return
		}
		try {
			const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
			const formatted = await stringifyConfigYaml(syntax.value)
			setDraft(formatted)
			setMessage('')
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
		}
	}, [baseline, currentText, pending, snapshot.readonly])

	async function save(action: 'save' | 'replace' | 'inherit' = 'save') {
		if (!baseline || guard.current || snapshot.readonly || (action !== 'inherit' && !dirty)) return
		guard.current = true
		setPending(true)
		setMessage('')
		let submitted = false
		try {
			const latest = action === 'replace'
			const options = {
				expectedManagedRevision: latest ? snapshot.managedRevision : baseline.revision,
			}
			let result
			if (action === 'inherit') {
				submitted = true
				result = await management.config.reset(owner, undefined, options)
			} else {
				const syntax = await validateYamlSyntax(draft!)
				if (!syntax.ok) {
					setDiagnostics(syntax.diagnostics)
					setValidationStatus('invalid')
					setMessage(syntax.diagnostics.map((d) => `L${d.line}: ${d.message}`).join('\n'))
					return
				}
				const keys = latest ? Object.keys(snapshot.managedInput ?? {}) : baseline.keys
				submitted = true
				result = await management.config.patch(
					owner,
					{ set: syntax.value, remove: keys.map((key) => [key]) },
					options,
				)
			}
			if (result.ok === false) {
				if (result.code === 'revision_conflict') setConflicted(true)
				if (result.code === 'validation_failed') {
					const schemaDiags = mapSchemaErrorsToYamlDiagnostics(draft ?? '', result.errors)
					setDiagnostics(schemaDiags)
					setValidationStatus('invalid')
					setMessage(
						Object.values(result.errors)
							.flatMap((group) => Object.values(group).flat())
							.map((issue) => issue.path.join('.') + ' ' + issue.message)
							.join('\n'),
					)
				} else {
					setMessage(result.message)
				}
				if (result.code === 'revision_conflict' || result.state === 'unknown')
					await refreshPluginConfig(cache, owner)
				return
			}

			submittedSnapshot.current = snapshot
			commitPluginConfig(cache, owner, result)
			setBaseline(await readBaseline(result))
			state.current.dirty = false
			state.current.token++
			setDraft(undefined)
			setConflicted(false)
			setDiagnostics([])
			setValidationStatus('idle')
			setMessage(
				result.application === 'applied'
					? m['config.yamlApplied']({}, opts)
					: result.application === 'deferred'
						? m['config.yamlDeferred']({}, opts)
						: (result.applyFailure?.message ?? m['config.yamlNotApplied']({}, opts)),
			)
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
			if (submitted) await refreshPluginConfig(cache, owner).catch(() => {})
		} finally {
			guard.current = false
			setPending(false)
		}
	}

	function discard() {
		setDraft(undefined)
		setConflicted(false)
		setDiagnostics([])
		setValidationStatus('idle')
		setMessage('')
	}

	const state = useRef({ dirty, draft, baseline, pending, token: 0, save })
	const last = state.current
	const changed = draft !== last.draft || pending !== last.pending || baseline !== last.baseline
	state.current = { dirty, draft, baseline, pending, token: last.token + Number(changed), save }
	useEffect(() => {
		if (!document) return
		const editor = {
			getState: () => ({
				hasUnsavedChanges: state.current.dirty,
				token: String(state.current.token),
			}),
			isWritePending: () => guard.current,
			save: () => state.current.save(),
		}
		document.state.editor = editor
		return () => {
			if (document.state.editor === editor) document.state.editor = undefined
		}
	}, [document])
	useEffect(() => {
		onDirtyChange(dirty || pending)
		workspace?.notifyContentState()
	}, [dirty, pending, onDirtyChange, workspace])

	const isReadOnly = snapshot.readonly || pending || !baseline
	const isEmptyInherited = !dirty && !isReadOnly && currentText.trim() === '{}'
	const hasEffectiveValues =
		snapshot.effectiveInput !== null &&
		snapshot.effectiveInput !== undefined &&
		typeof snapshot.effectiveInput === 'object' &&
		Object.keys(snapshot.effectiveInput as Record<string, unknown>).length > 0

	const fillFromEffective = useCallback(async () => {
		if (isReadOnly || !hasEffectiveValues) return
		try {
			const { stringifyConfigYaml } = await import('@pluxel/host/config-yaml')
			const formatted = await stringifyConfigYaml(snapshot.effectiveInput ?? {})
			if (formatted.trim() && formatted.trim() !== '{}') {
				setDraft(formatted)
				setMessage('')
			}
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
		}
	}, [hasEffectiveValues, isReadOnly, snapshot.effectiveInput])

	return (
		<div className="plx-yamlEditor">
			<div className="plx-pluginWorkbench__configToolbar">
				<div className="plx-pluginWorkbench__configActionDock">
					<div className="plx-pluginWorkbench__configActionSummary">
						<Badge variant="light" color={dirty ? 'yellow' : 'green'}>
							{dirty ? m['config.unsaved']({}, opts) : m['config.saved']({}, opts)}
						</Badge>
						{validationStatus === 'checking' ? (
							<Badge variant="light" color="blue" leftSection={<Loader size={10} />}>
								{m['config.yamlChecking']({}, opts)}
							</Badge>
						) : validationStatus === 'invalid' && diagnostics.length > 0 ? (
							<Badge
								variant="light"
								color="red"
								leftSection={<IconAlertCircle size={12} aria-hidden />}
							>
								{m['config.yamlErrorCount']({ count: diagnostics.length }, opts)}
							</Badge>
						) : validationStatus === 'valid' ? (
							<Badge variant="light" color="teal" leftSection={<IconCheck size={12} aria-hidden />}>
								{m['config.yamlValid']({}, opts)}
							</Badge>
						) : null}
						<Tooltip label={m['config.yamlInfoHint']({}, opts)} withArrow multiline maw={340}>
							<ActionIcon
								variant="subtle"
								color="gray"
								size="xs"
								aria-label={m['config.yamlInfoAria']({}, opts)}
								className="plx-pluginWorkbench__configInfoBtn"
							>
								<IconInfoCircle size={14} />
							</ActionIcon>
						</Tooltip>
					</div>

					<Group
						gap={6}
						wrap="wrap"
						justify="flex-end"
						className="plx-pluginWorkbench__configActionButtons"
					>
						<Tooltip label={m['config.yamlFormatTooltip']({}, opts)} withArrow>
							<Button
								size="xs"
								variant="subtle"
								leftSection={<IconWand size={14} />}
								disabled={isReadOnly}
								onClick={() => void formatYaml()}
							>
								{m['config.yamlFormat']({}, opts)}
							</Button>
						</Tooltip>
						<Menu position="bottom-end" width={250}>
							<Menu.Target>
								<Button
									size="xs"
									variant="subtle"
									leftSection={<IconTag size={14} />}
									disabled={isReadOnly}
								>
									{m['config.yamlTags']({}, opts)}
								</Button>
							</Menu.Target>
							<Menu.Dropdown>
								<Menu.Label>{m['config.yamlTagsMenuLabel']({}, opts)}</Menu.Label>
								{YAML_TAG_SNIPPETS.map((item) => (
									<Menu.Item
										key={item.label}
										onClick={() => editorRef.current?.insertSnippet(item.snippet)}
									>
										<Text size="xs" ff="monospace">
											{item.label}
										</Text>
									</Menu.Item>
								))}
							</Menu.Dropdown>
						</Menu>
						<Button
							size="xs"
							variant={showEffective ? 'light' : 'subtle'}
							leftSection={<IconColumns2 size={14} />}
							onClick={() => setShowEffective((open) => !open)}
						>
							{m['config.yamlEffectiveToggle']({}, opts)}
						</Button>
						<Button size="xs" variant="default" disabled={!dirty || pending} onClick={discard}>
							{m['config.undoDraft']({}, opts)}
						</Button>
						<Button
							size="xs"
							variant="subtle"
							leftSection={<IconRestore size={14} />}
							disabled={
								!baseline || dirty || pending || snapshot.readonly || snapshot.managedInput === null
							}
							onClick={() => void save('inherit')}
						>
							{m['config.restoreInheritance']({}, opts)}
						</Button>
						<Button
							size="xs"
							leftSection={<IconDeviceFloppy size={14} />}
							loading={pending}
							disabled={!dirty || snapshot.readonly}
							onClick={() => void save()}
						>
							{m['config.saveYaml']({}, opts)}
						</Button>
						{modeControl ? (
							<div className="plx-pluginWorkbench__configModeControl">{modeControl}</div>
						) : null}
					</Group>
				</div>
			</div>

			{dirty && (conflicted || newerRevision) && (
				<Alert color="yellow" title={m['config.conflictTitle']({}, opts)} my="xs">
					<Text size="sm">{m['config.conflictYamlBody']({}, opts)}</Text>
					<Group gap="xs" mt="xs">
						<Button
							size="xs"
							variant="default"
							disabled={!newerRevision || pending}
							onClick={discard}
						>
							{m['config.discardAndReload']({}, opts)}
						</Button>
						<Button
							size="xs"
							disabled={!newerRevision || pending || snapshot.readonly}
							onClick={() => void save('replace')}
						>
							{m['config.resubmitLatest']({}, opts)}
						</Button>
					</Group>
				</Alert>
			)}

			{isEmptyInherited && (
				<Group
					gap="xs"
					px="xs"
					py={6}
					justify="space-between"
					wrap="wrap"
					style={{
						borderBottom: '1px solid var(--plx-border)',
						background: 'var(--plx-raised)',
					}}
				>
					<Text size="xs" c="dimmed">
						{m['config.yamlEmptyHint']({}, opts)}
					</Text>
					<Group gap={6} wrap="nowrap">
						{hasEffectiveValues && (
							<Button size="compact-xs" variant="light" onClick={() => void fillFromEffective()}>
								{m['config.yamlFillEffective']({}, opts)}
							</Button>
						)}
						{!showEffective && (
							<Button size="compact-xs" variant="default" onClick={() => setShowEffective(true)}>
								{m['config.yamlEffectiveToggle']({}, opts)}
							</Button>
						)}
					</Group>
				</Group>
			)}

			<div className="plx-yamlEditor__workspace" data-split={showEffective ? 'true' : undefined}>
				<div className="plx-yamlEditor__pane">
					<Suspense
						fallback={
							<Textarea
								aria-label={m['config.modeYaml']({}, opts)}
								rows={14}
								spellCheck={false}
								readOnly={isReadOnly}
								value={currentText}
								onChange={(event) => setDraft(event.currentTarget.value)}
								styles={{
									input: { fontFamily: 'var(--mantine-font-family-monospace)', fontSize: 12.5 },
								}}
							/>
						}
					>
						<LazyYamlCodeEditor
							value={currentText}
							readOnly={isReadOnly}
							diagnostics={diagnostics}
							sections={sections}
							onChange={(next) => setDraft(next)}
							onSave={() => void save()}
							editorRef={editorRef}
							ariaLabel={m['config.modeYaml']({}, opts)}
						/>
					</Suspense>
				</div>

				{showEffective ? (
					<div className="plx-yamlEditor__previewPane">
						<div className="plx-yamlEditor__previewHeader">
							<Text size="xs" fw={600} c="dimmed" truncate>
								{m['config.yamlEffectiveHeader']({}, opts)}
							</Text>
							{!isReadOnly && effectiveText.trim() && effectiveText.trim() !== '{}' ? (
								<Button size="compact-xs" variant="subtle" onClick={() => setDraft(effectiveText)}>
									{m['config.yamlLoadDraft']({}, opts)}
								</Button>
							) : null}
						</div>
						<div className="plx-yamlEditor__previewBody">
							<Suspense
								fallback={<pre className="plx-yamlEditor__previewFallback">{effectiveText}</pre>}
							>
								<LazyYamlCodeEditor
									value={effectiveText}
									readOnly
									ariaLabel={m['config.yamlEffectiveHeader']({}, opts)}
								/>
							</Suspense>
						</div>
					</div>
				) : null}
			</div>

			{diagnostics.length > 0 ? (
				<div
					className="plx-yamlEditor__diagnostics"
					role="alert"
					aria-label={m['config.yamlDiagnosticsAria']({}, opts)}
				>
					{diagnostics.map((diag, index) => (
						<button
							key={`${diag.source}:${diag.line}:${diag.column}:${index}`}
							type="button"
							className="plx-yamlEditor__diagRow"
							onClick={() => editorRef.current?.jumpTo(diag.from)}
						>
							<Badge
								size="xs"
								color={diag.severity === 'error' ? 'red' : 'yellow'}
								variant="light"
								style={{ flexShrink: 0 }}
							>
								{diag.source === 'schema' ? 'Schema' : 'YAML'}
							</Badge>
							<span className="plx-yamlEditor__diagLoc">
								L{diag.line}:{diag.column}
							</span>
							<span className="plx-yamlEditor__diagMsg">{diag.message}</span>
						</button>
					))}
				</div>
			) : null}

			{message && (
				<Text size="xs" c="dimmed" role="status" className="plx-yamlEditor__statusMessage">
					{message}
				</Text>
			)}
		</div>
	)
}
