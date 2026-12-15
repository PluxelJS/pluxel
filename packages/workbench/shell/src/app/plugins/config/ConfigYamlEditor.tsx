import type { FieldNode } from 'valibot-form'
import { m } from '#i18n/messages'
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
	IconDots,
	IconRestore,
	IconTag,
	IconWand,
} from '@tabler/icons-react'
import { useQueryClient } from '@tanstack/react-query'
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
} from 'react'
import { pluginNodeIndexKey, type PluginNodeAddress } from '@pluxel/core'
import { useRuntimeManagementClient } from '../../../runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { useWorkbenchEditor } from '../../workbench/useWorkbenchEditor'
import {
	isCurrentConfigWrite,
	writePluginConfig,
	refreshPluginConfig,
	type PluginConfigSection,
	type PluginConfigSnapshot,
} from './usePluginConfig'
import type { YamlCodeEditorHandle } from './YamlCodeEditor'
import {
	mapSchemaErrorsToYamlDiagnostics,
	validateYamlSyntax,
	type YamlDiagnostic,
	type YamlSyntaxCheckResult,
} from './yamlDiagnostics'

const LazyYamlCodeEditor = lazy(() => import('./YamlCodeEditor'))

type Baseline = { text: string; revision: string; input: Readonly<Record<string, unknown>> }
type YamlValidation =
	| { status: 'idle' | 'checking' | 'valid' }
	| { status: 'invalid'; diagnostics: YamlDiagnostic[] }
	| { status: 'unavailable'; message: string }

const NO_DIAGNOSTICS: YamlDiagnostic[] = []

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
		input,
	}
}

const EMPTY_SECTIONS: readonly PluginConfigSection[] = []

export function ConfigYamlEditor({
	owner,
	snapshot,
	readBlocked = false,
	sections = EMPTY_SECTIONS,
	onDirtyChange,
	modeControl,
}: {
	owner: PluginNodeAddress
	snapshot: PluginConfigSnapshot
	readBlocked?: boolean
	sections?: readonly PluginConfigSection[]
	onDirtyChange: (dirty: boolean) => void
	modeControl?: ReactNode
}) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const cache = useQueryClient()
	const editorRef = useRef<YamlCodeEditorHandle | null>(null)
	const [baseline, setBaselineState] = useState<Baseline>()
	const [draft, setDraftState] = useState<string>()
	const [pending, setPending] = useState(false)
	const [conflicted, setConflicted] = useState(false)
	const [message, setMessage] = useState('')
	const [validation, setValidation] = useState<YamlValidation>({ status: 'idle' })
	const diagnostics = validation.status === 'invalid' ? validation.diagnostics : NO_DIAGNOSTICS
	const [showEffective, setShowEffective] = useState(false)
	const [effectiveText, setEffectiveText] = useState('')
	const guard = useRef(false)
	const submittedSnapshot = useRef<PluginConfigSnapshot | undefined>(undefined)
	const baselineRef = useRef<Baseline | undefined>(undefined)
	const draftRef = useRef<string | undefined>(undefined)
	const revisionRef = useRef(0)
	const saveValidatedTextRef = useRef<string | undefined>(undefined)
	const validationRunId = useRef(0)
	const ownerKey = pluginNodeIndexKey(owner)
	const ownerRef = useRef(owner)
	useLayoutEffect(() => {
		ownerRef.current = owner
	})

	const setBaseline = useCallback((next: Baseline | undefined) => {
		baselineRef.current = next
		revisionRef.current++
		setBaselineState(next)
	}, [])
	const setDraft = useCallback((next: string | undefined) => {
		saveValidatedTextRef.current = undefined
		draftRef.current = next
		revisionRef.current++
		setDraftState(next)
	}, [])

	const currentText = draft ?? baseline?.text ?? ''
	const dirty = draft !== undefined && draft !== baseline?.text
	const newerRevision = baseline !== undefined && baseline.revision !== snapshot.managedRevision
	const canWrite = !snapshot.readonly && !readBlocked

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
				setValidation({ status: 'idle' })
			} catch (error) {
				if (active) setMessage(error instanceof Error ? error.message : String(error))
			}
		}
		void refreshBaseline()
		return () => {
			active = false
		}
	}, [baseline?.revision, snapshot, dirty, pending, setBaseline, setDraft])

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

	// Each draft owns its timers and async replies, including a syntax import still in flight.
	useEffect(() => {
		if (!baseline || !dirty) {
			validationRunId.current++
			setValidation({ status: 'idle' })
			return
		}
		if (guard.current || saveValidatedTextRef.current === currentText) return
		let active = true
		const runId = ++validationRunId.current
		const isCurrent = () => active && validationRunId.current === runId
		let serverTimer: ReturnType<typeof setTimeout> | undefined
		setValidation({ status: 'checking' })

		const checkServer = async (input: Baseline['input']) => {
			if (!isCurrent()) return
			try {
				const targetOwner = ownerRef.current
				const result = await management.config.validate(
					targetOwner,
					yamlPatch(baseline.input, input),
					{
						expectedManagedRevision: baseline.revision,
					},
				)
				if (!isCurrent()) return
				if (result.ok) {
					setValidation({ status: 'valid' })
				} else if (result.code === 'validation_failed') {
					const errors = mapSchemaErrorsToYamlDiagnostics(currentText, result.errors)
					setValidation(
						errors.length > 0
							? { status: 'invalid', diagnostics: errors }
							: { status: 'unavailable', message: result.message },
					)
				} else if (result.code === 'revision_conflict') {
					setValidation({ status: 'idle' })
					setConflicted(true)
					await refreshPluginConfig(cache, targetOwner)
				} else {
					setValidation({ status: 'unavailable', message: result.message })
				}
			} catch (error) {
				if (isCurrent())
					setValidation({
						status: 'unavailable',
						message: error instanceof Error ? error.message : String(error),
					})
			}
		}
		const checkLocal = async () => {
			if (!isCurrent()) return
			const syntax = await validateYamlDraft(
				currentText,
				sections,
				m['config.yamlSecretInPlaintext']({}, { locale }),
			)
			if (!isCurrent()) return
			if (!syntax.ok) {
				setValidation({ status: 'invalid', diagnostics: syntax.diagnostics })
			} else if (readBlocked || newerRevision || conflicted) {
				setValidation({ status: 'idle' })
			} else {
				serverTimer = setTimeout(() => void checkServer(syntax.value), 350)
			}
		}
		const syntaxTimer = setTimeout(() => void checkLocal(), 250)
		return () => {
			active = false
			clearTimeout(syntaxTimer)
			clearTimeout(serverTimer)
		}
	}, [
		baseline,
		cache,
		conflicted,
		currentText,
		dirty,
		locale,
		management.config,
		newerRevision,
		ownerKey,
		readBlocked,
		sections,
	])

	const formatYaml = useCallback(async () => {
		if (!baseline || snapshot.readonly || pending) return
		const syntax = await validateYamlSyntax(currentText)
		if (!syntax.ok) {
			setValidation({ status: 'invalid', diagnostics: syntax.diagnostics })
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
	}, [baseline, currentText, pending, setDraft, snapshot.readonly])

	async function save(action: 'save' | 'replace' | 'inherit' = 'save') {
		const activeBaseline = baselineRef.current
		const submittedDraft = draftRef.current
		const isDirty = submittedDraft !== undefined && submittedDraft !== activeBaseline?.text
		if (!activeBaseline || guard.current || !canWrite || (action !== 'inherit' && !isDirty)) return
		guard.current = true
		validationRunId.current++
		revisionRef.current++
		setPending(true)
		setMessage('')
		try {
			const latest = action === 'replace'
			const options = {
				expectedManagedRevision: latest ? snapshot.managedRevision : activeBaseline.revision,
			}
			let result
			if (action === 'inherit') {
				result = await writePluginConfig(cache, owner, () =>
					management.config.reset(owner, undefined, options),
				)
			} else {
				const syntax = await validateYamlDraft(
					submittedDraft!,
					sections,
					m['config.yamlSecretInPlaintext']({}, opts),
				)
				if (!syntax.ok) {
					saveValidatedTextRef.current = submittedDraft
					setValidation({ status: 'invalid', diagnostics: syntax.diagnostics })
					setMessage(syntax.diagnostics.map((d) => `L${d.line}: ${d.message}`).join('\n'))
					return
				}
				const previous = latest ? (snapshot.managedInput ?? {}) : activeBaseline.input
				const patch = yamlPatch(previous, syntax.value)
				result = await writePluginConfig(cache, owner, () =>
					management.config.patch(owner, patch, options),
				)
			}
			if (result.ok === false) {
				if (result.code === 'revision_conflict') setConflicted(true)
				if (result.code === 'validation_failed') {
					saveValidatedTextRef.current = submittedDraft
					const schemaDiags = mapSchemaErrorsToYamlDiagnostics(submittedDraft ?? '', result.errors)
					setValidation({ status: 'invalid', diagnostics: schemaDiags })
					setMessage(
						Object.values(result.errors)
							.flatMap((group) => Object.values(group).flat())
							.map((issue) => issue.path.join('.') + ' ' + issue.message)
							.join('\n'),
					)
				} else {
					setMessage(result.message)
				}
				return
			}

			const receipt =
				result.application === 'applied'
					? m['config.yamlApplied']({}, opts)
					: result.application === 'deferred'
						? m['config.yamlDeferred']({}, opts)
						: (result.applyFailure?.message ?? m['config.yamlNotApplied']({}, opts))
			setMessage(receipt)
			if (!isCurrentConfigWrite(cache, owner, result)) return
			submittedSnapshot.current = snapshot
			if (draftRef.current === submittedDraft) {
				draftRef.current = undefined
				saveValidatedTextRef.current = undefined
			}
			revisionRef.current++
			setDraftState((current) => (current === submittedDraft ? undefined : current))
			setConflicted(false)
			setValidation({ status: 'idle' })
			try {
				setBaseline(await readBaseline(result))
			} catch (error) {
				setBaseline(undefined)
				setMessage([receipt, error instanceof Error ? error.message : String(error)].join(' '))
			}
		} catch (error) {
			setMessage(error instanceof Error ? error.message : String(error))
		} finally {
			guard.current = false
			revisionRef.current++
			setPending(false)
		}
	}

	function discard() {
		setDraft(undefined)
		setConflicted(false)
		setValidation({ status: 'idle' })
		setMessage('')
	}

	useWorkbenchEditor({
		dirty,
		pending,
		getState: () => ({
			hasUnsavedChanges:
				draftRef.current !== undefined && draftRef.current !== baselineRef.current?.text,
			token: String(revisionRef.current),
		}),
		isWritePending: () => guard.current,
		save: () => save(),
	})

	useEffect(() => {
		onDirtyChange(dirty || pending)
	}, [dirty, pending, onDirtyChange])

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
	}, [hasEffectiveValues, isReadOnly, setDraft, snapshot.effectiveInput])

	return (
		<div className="plx-yamlEditor">
			<div className="plx-pluginWorkbench__configToolbar">
				<div className="plx-pluginWorkbench__configActionDock">
					<div className="plx-pluginWorkbench__configActionSummary">
						<Badge size="sm" variant="light" color={dirty ? 'yellow' : 'green'}>
							{dirty ? m['config.unsaved']({}, opts) : m['config.saved']({}, opts)}
						</Badge>
						{validation.status === 'checking' ? (
							<Badge size="sm" variant="light" color="blue" leftSection={<Loader size={10} />}>
								{m['config.yamlChecking']({}, opts)}
							</Badge>
						) : validation.status === 'invalid' && diagnostics.length > 0 ? (
							<Badge
								size="sm"
								variant="light"
								color="red"
								leftSection={<IconAlertCircle size={12} aria-hidden />}
							>
								{m['config.yamlErrorCount']({ count: diagnostics.length }, opts)}
							</Badge>
						) : validation.status === 'valid' ? (
							<Badge
								size="sm"
								variant="light"
								color="teal"
								leftSection={<IconCheck size={12} aria-hidden />}
							>
								{m['config.yamlValid']({}, opts)}
							</Badge>
						) : null}
					</div>

					<Group
						gap={6}
						wrap="wrap"
						justify="flex-end"
						className="plx-pluginWorkbench__configActionButtons"
					>
						{dirty ? (
							<Button size="compact-xs" variant="default" disabled={pending} onClick={discard}>
								{m['config.undoDraft']({}, opts)}
							</Button>
						) : null}
						<Button
							size="compact-xs"
							variant={dirty ? 'filled' : 'default'}
							leftSection={<IconDeviceFloppy size={13} />}
							loading={pending}
							disabled={!dirty || !canWrite}
							onClick={() => void save()}
						>
							{m['config.saveYaml']({}, opts)}
						</Button>
						<Button
							size="compact-xs"
							variant={showEffective ? 'light' : 'default'}
							leftSection={<IconColumns2 size={13} />}
							onClick={() => setShowEffective((open) => !open)}
						>
							{m['config.yamlEffectiveToggle']({}, opts)}
						</Button>
						{modeControl ? (
							<div className="plx-pluginWorkbench__configModeControl">{modeControl}</div>
						) : null}
						<Menu position="bottom-end" width={250} shadow="md">
							<Menu.Target>
								<Tooltip label={m['plugin.moreActions']({}, opts)} openDelay={300}>
									<ActionIcon
										type="button"
										size="sm"
										variant="subtle"
										color="gray"
										aria-label={m['plugin.moreActions']({}, opts)}
									>
										<IconDots size={15} />
									</ActionIcon>
								</Tooltip>
							</Menu.Target>
							<Menu.Dropdown>
								<Menu.Item
									leftSection={<IconWand size={14} />}
									disabled={isReadOnly}
									onClick={() => void formatYaml()}
								>
									{m['config.yamlFormat']({}, opts)}
								</Menu.Item>
								<Menu.Item
									leftSection={<IconRestore size={14} />}
									disabled={
										!baseline || dirty || pending || !canWrite || snapshot.managedInput === null
									}
									onClick={() => void save('inherit')}
								>
									{m['config.restoreInheritance']({}, opts)}
								</Menu.Item>
								<Menu.Divider />
								<Menu.Label>{m['config.yamlTagsMenuLabel']({}, opts)}</Menu.Label>
								{YAML_TAG_SNIPPETS.map((item) => (
									<Menu.Item
										key={item.label}
										leftSection={<IconTag size={13} />}
										disabled={isReadOnly}
										onClick={() => editorRef.current?.insertSnippet(item.snippet)}
									>
										<Text size="xs" ff="monospace">
											{item.label}
										</Text>
									</Menu.Item>
								))}
							</Menu.Dropdown>
						</Menu>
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
							disabled={readBlocked || !newerRevision || pending}
							onClick={discard}
						>
							{m['config.discardAndReload']({}, opts)}
						</Button>
						<Button
							size="xs"
							disabled={!newerRevision || pending || !canWrite}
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

			{validation.status === 'unavailable' && (
				<Alert color="yellow" role="alert">
					{validation.message}
				</Alert>
			)}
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

function yamlRecord(input: unknown): input is Readonly<Record<string, unknown>> {
	return (
		!!input &&
		typeof input === 'object' &&
		[null, Object.prototype].includes(Object.getPrototypeOf(input))
	)
}

function yamlPatch(
	previous: Readonly<Record<string, unknown>>,
	set: Readonly<Record<string, unknown>>,
) {
	const remove: string[][] = []
	function walk(
		current: Readonly<Record<string, unknown>>,
		next: Readonly<Record<string, unknown>>,
		path: readonly string[],
	) {
		for (const [key, value] of Object.entries(current)) {
			const at = [...path, key]
			if (!Object.hasOwn(next, key)) remove.push(at)
			else if (yamlRecord(value) && yamlRecord(next[key])) walk(value, next[key], at)
		}
	}
	walk(previous, set, [])
	return { set, remove }
}

async function validateYamlDraft(
	text: string,
	sections: readonly PluginConfigSection[],
	message: string,
): Promise<YamlSyntaxCheckResult> {
	const syntax = await validateYamlSyntax(text)
	if (!syntax.ok) return syntax
	const diagnostics = yamlCredentialDiagnostics(text, syntax.value, sections, message)
	return diagnostics.length > 0 ? { ok: false, diagnostics } : syntax
}

function yamlCredentialDiagnostics(
	text: string,
	input: Readonly<Record<string, unknown>>,
	sections: readonly PluginConfigSection[],
	message: string,
) {
	const errors: Array<{ path: string[]; message: string }> = []
	function visit(node: FieldNode, value: unknown, path: string[]) {
		if (node.kind === 'secret') {
			errors.push({ path, message })
			return
		}
		if (!yamlRecord(value)) return
		if (node.kind === 'object') fields(node.fields, value, path)
		else if (node.kind === 'record' && node.value) {
			for (const [key, item] of Object.entries(value)) visit(node.value, item, [...path, key])
		} else if (node.kind === 'union') {
			for (const field of [
				...node.sharedFields,
				...node.branches.flatMap((branch) => branch.fields),
			]) {
				if (Object.hasOwn(value, field.key))
					visit(field.node, value[field.key], [...path, field.key])
			}
		}
	}
	function fields(
		nodes: readonly FieldNode[],
		value: Readonly<Record<string, unknown>>,
		path: readonly string[],
	) {
		for (const node of nodes) {
			if (node.name !== undefined && Object.hasOwn(value, node.name))
				visit(node, value[node.name], [...path, node.name])
		}
	}
	for (const section of sections) {
		let value: unknown = input
		for (const key of section.path) value = yamlRecord(value) ? value[key] : undefined
		if (yamlRecord(value)) fields(section.fields, value, section.path)
	}
	return errors.length > 0
		? mapSchemaErrorsToYamlDiagnostics(text, { _root: { _root: errors } })
		: []
}
