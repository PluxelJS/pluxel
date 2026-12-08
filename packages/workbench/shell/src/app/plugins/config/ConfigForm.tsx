import { useQuery } from '@tanstack/react-query'
import { managementQueryKeys } from '../../managementQuery'
import { m } from '#i18n'
import { Alert, Box, Button, Group, Text } from '@mantine/core'
import { useHotkeys } from '@mantine/hooks'
import { type PluginNodeAddress } from '@pluxel/core'
import { createAtom } from '@tanstack/react-store'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fieldContains, type FieldNode } from 'valibot-form'
import type { ConfigPatch, ConfigValidationErrors } from '@pluxel/services/management/client'

import { useRuntimeManagementClient } from '../../../runtime'
import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { PLUGIN_DETAIL_HOTKEYS } from '../../workbench/shortcuts'
import { ConfigTabContent } from './ConfigTab'
import { useConfigForms, type ConfigFormState } from './useConfigForms'
import {
	ConfigActionDock,
	type DirtySectionEntry,
	type PendingFieldDiff,
} from './components/ConfigActionDock'
import {
	ConfigSectionRail,
	ConfigSectionStrip,
	shouldUseSectionRail,
	type ConfigSectionNavItem,
} from './components/ConfigSectionNav'
import type { ConfigSearchEntry } from './components/FormToc'
import { editableConfigPaths, hasInvalidSecretDraft } from 'valibot-form/web'
import { type PluginConfigSection, type PluginConfigSnapshot } from './usePluginConfig'
import { useConfigSave } from './useConfigSave'
import {
	mapConfigValidationErrors,
	mountedFieldNames,
	ValidationSummary,
} from '../../forms/serverValidation'
import { useOptionalWorkbenchDocument } from '../../workbench/document'
import { useOptionalWorkspaceSession } from '../../workbench/workspaceContext'
import { applyConfigSources } from './presentationAdapter'

const EMPTY_INPUT: Record<string, unknown> = {}
const EMPTY_SUMMARY: readonly string[] = []
const EMPTY_FORM_STATE: ConfigFormState = {
	dirty: false,
	canSubmit: false,
	submitting: false,
}
const EMPTY_ERROR_COUNTS: Readonly<Record<string, number>> = {}

type ConfigFormProps = {
	owner: PluginNodeAddress
	displayName: string
	snapshot: PluginConfigSnapshot
	active?: boolean
	onDirtyChange?: (dirty: boolean) => void
	sections: readonly PluginConfigSection[]
	modeControl?: ReactNode
}

type SectionItem = {
	key: string
	label: string
	shortLabel: string
	pathLabel?: string
	description?: string
	path: readonly string[]
	fields: readonly FieldNode[]
	savedValue: Record<string, unknown>
}

export function ConfigForm(props: ConfigFormProps) {
	const identity = JSON.stringify([props.owner, props.sections.map(({ path }) => path)])
	return <ConfigFormInstance key={identity} {...props} />
}

function ConfigFormInstance({
	owner,
	displayName,
	snapshot,
	active = true,
	onDirtyChange,
	sections,
	modeControl,
}: ConfigFormProps) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const management = useRuntimeManagementClient()
	const readOnly = snapshot.readonly
	const hasSecrets = sections.some(({ fields }) =>
		fields.some((field) => fieldContains(field, (node) => node.kind === 'secret')),
	)
	const security = useQuery({
		queryKey: managementQueryKeys.securityOverview(),
		queryFn: () => management.security.readOverview(),
		enabled: hasSecrets,
	})
	const vault = security.data?.vault.state
	const [editingRevision, setEditingRevision] = useState(snapshot.managedRevision)
	const [conflicted, setConflicted] = useState(false)
	const onConflict = useCallback(() => setConflicted(true), [])
	const latestRevision = useRef(snapshot.managedRevision)
	const document = useOptionalWorkbenchDocument()
	const workspace = useOptionalWorkspaceSession()
	const { mutateAsync: saveConfig, isPending: saving, variables } = useConfigSave({ owner })
	const savingRef = useRef(false)
	const saveRevision = useRef(0)
	const generalLabel = m['config.general']({}, opts)

	const sectionItems = useMemo<SectionItem[]>(
		() =>
			sections
				.filter(({ fields }) => fields.some(hasVisibleField))
				.map((section) => {
					const savedValue = recordAtPath(snapshot.managedInput ?? EMPTY_INPUT, section.path)
					const pathLabel = section.path.length === 0 ? undefined : section.path.join(' / ')
					const friendlyTitle = section.title?.trim() || undefined
					const item: {
						key: string
						label: string
						shortLabel: string
						pathLabel?: string
						description?: string
						path: typeof section.path
						fields: ReturnType<typeof applyConfigSources>
						savedValue: Record<string, unknown>
					} = {
						key: JSON.stringify(section.path),
						label: friendlyTitle ?? pathLabel ?? generalLabel,
						shortLabel:
							friendlyTitle ?? (section.path.length === 0 ? generalLabel : section.path.at(-1)!),
						path: section.path,
						fields: applyConfigSources(
							section.fields,
							snapshot.sources,
							section.path,
							snapshot.effectiveInput,
							snapshot.ok ? snapshot.config : undefined,
							locale,
						),
						savedValue,
					}
					if (pathLabel) item.pathLabel = pathLabel
					if (section.description) item.description = section.description
					return item
				}),
		[generalLabel, locale, snapshot, sections],
	)
	const [activeKey, setActiveKey] = useState(sectionItems[0]?.key ?? '')
	const [overridesOnly, setOverridesOnly] = useState(false)
	const toggleOverridesOnly = useCallback(() => setOverridesOnly((value) => !value), [])
	const disableOverridesOnly = useCallback(() => setOverridesOnly(false), [])
	const [pendingJump, setPendingJump] = useState<{
		sectionKey: string
		fieldPath: string
		fieldName: string
		label: string
		nonce: number
	} | null>(null)
	const { formStates, forms, states, registerForm } = useConfigForms()
	const [validationSummary, setValidationSummary] = useState(EMPTY_SUMMARY)
	const [sectionErrorCounts, setSectionErrorCounts] =
		useState<Readonly<Record<string, number>>>(EMPTY_ERROR_COUNTS)
	const clearSummary = useCallback(() => {
		setValidationSummary(EMPTY_SUMMARY)
		setSectionErrorCounts(EMPTY_ERROR_COUNTS)
	}, [])
	const showValidation = useCallback(
		(errors: ConfigValidationErrors, submitted: ReadonlySet<string>) => {
			const registered = forms.get()
			const { fieldsBySection, summary } = mapConfigValidationErrors(
				errors,
				sections.map(({ path }) => {
					const key = JSON.stringify(path)
					const form = submitted.has(key) ? registered[key]?.form : undefined
					return { key, path, mounted: form && mountedFieldNames(form) }
				}),
			)
			const counts: Record<string, number> = {}
			for (const [key, fields] of fieldsBySection) {
				registered[key]?.form.setErrorMap({ onServer: { fields } } as never)
				counts[key] = Object.keys(fields).length
			}
			setSectionErrorCounts(counts)
			setValidationSummary(summary)
		},
		[forms, sections],
	)
	const clearValidation = useCallback(() => {
		clearSummary()
		for (const { form } of Object.values(forms.get()))
			form.setErrorMap({ onServer: { fields: {} } } as never)
	}, [clearSummary, forms])

	useEffect(() => {
		if (sectionItems.some((section) => section.key === activeKey)) return
		setActiveKey(sectionItems[0]?.key ?? '')
	}, [activeKey, sectionItems])

	const dirtySections = sectionItems.filter((section) => formStates[section.key]?.dirty)
	const dirtyEntries = useMemo<DirtySectionEntry[]>(
		() =>
			dirtySections.map((section) => ({
				key: section.key,
				label: section.label,
				pathLabel: section.pathLabel,
			})),
		[dirtySections],
	)
	const pendingDiffsAtom = useMemo(
		() =>
			createAtom<Readonly<Record<string, readonly PendingFieldDiff[]>>>(() => {
				const registered = forms.get()
				const diffs: Record<string, readonly PendingFieldDiff[]> = {}
				for (const section of sectionItems) {
					const bridge = registered[section.key]
					if (!bridge) continue
					const patch = bridge.changes.get()
					if (!patch.set && !patch.remove?.length) continue
					diffs[section.key] = computePendingFieldDiffs(section.fields, patch, bridge.baseline)
				}
				return diffs
			}),
		[forms, sectionItems],
	)
	const newerRevision = snapshot.managedRevision !== editingRevision
	useEffect(() => {
		latestRevision.current = snapshot.managedRevision
	}, [snapshot.managedRevision])
	useEffect(() => {
		if (dirtySections.length === 0 && !saving) {
			setEditingRevision(latestRevision.current)
			setConflicted(false)
		}
	}, [dirtySections.length, saving, snapshot.managedRevision])
	const activeSection = sectionItems.find((section) => section.key === activeKey) ?? sectionItems[0]
	const resolvedActiveKey = activeSection?.key ?? ''
	const activeState = formStates[resolvedActiveKey] ?? EMPTY_FORM_STATE
	const activeBaseline = forms.get()[resolvedActiveKey]?.baseline
	const canRestoreInheritance = Boolean(
		activeSection &&
		activeBaseline &&
		editableConfigPaths(activeSection.fields, activeBaseline).length > 0,
	)
	const canSaveAll = dirtySections.every((section) => {
		const state = formStates[section.key]
		return Boolean(state?.canSubmit && !state.submitting)
	})

	const sectionNavItems = useMemo<ConfigSectionNavItem[]>(
		() =>
			sectionItems.map((section) => ({
				key: section.key,
				path: section.path,
				label: section.label,
				shortLabel: section.shortLabel,
				pathLabel: section.pathLabel,
				description: section.description,
				dirty: Boolean(formStates[section.key]?.dirty),
				errorCount: sectionErrorCounts[section.key] ?? 0,
				overrideCount: editableConfigPaths(section.fields, section.savedValue).length,
				fieldCount: countLeafFields(section.fields),
			})),
		[formStates, sectionErrorCounts, sectionItems],
	)

	const searchEntries = useMemo<ConfigSearchEntry[]>(
		() =>
			sectionItems.flatMap((section) =>
				collectSearchEntries(section.fields, section.key, section.label),
			),
		[sectionItems],
	)

	const handleSelectSearchEntry = useCallback((entry: ConfigSearchEntry) => {
		setOverridesOnly(false)
		setActiveKey(entry.sectionKey)
		setPendingJump((prev) => ({
			sectionKey: entry.sectionKey,
			fieldPath: entry.fieldPath,
			fieldName: entry.fieldName,
			label: entry.label,
			nonce: (prev?.nonce ?? 0) + 1,
		}))
	}, [])

	const clearPendingJump = useCallback(() => setPendingJump(null), [])

	useEffect(() => {
		onDirtyChange?.(dirtySections.length > 0)
	}, [dirtySections.length, onDirtyChange])

	const submitCurrent = useCallback(() => {
		if (
			readOnly ||
			!activeState.dirty ||
			!activeState.canSubmit ||
			activeState.submitting ||
			saving
		)
			return
		void forms.get()[resolvedActiveKey]?.form.handleSubmit()
	}, [activeState, forms, readOnly, resolvedActiveKey, saving])

	const resetSection = useCallback(
		(key: string) => {
			if (saving) return
			const state = formStates[key]
			if (state?.submitting) return
			const bridge = forms.get()[key]
			if (!bridge) return
			clearSummary()
			bridge.reset()
		},
		[clearSummary, formStates, forms, saving],
	)

	const resetCurrent = useCallback(() => {
		resetSection(resolvedActiveKey)
	}, [resetSection, resolvedActiveKey])

	const restoreInheritance = useCallback(async () => {
		if (readOnly || savingRef.current || activeState.submitting || !activeSection) return
		const bridge = forms.get()[resolvedActiveKey]
		if (!bridge) return
		const submitted = bridge.form.state.values
		const paths = editableConfigPaths(activeSection.fields, bridge.baseline).map((path) =>
			activeSection.path.concat(path),
		)
		if (paths.length === 0) return
		savingRef.current = true
		saveRevision.current++
		clearValidation()
		try {
			await saveConfig({
				request: () =>
					management.config.reset(owner, paths, { expectedManagedRevision: editingRevision }),
				all: false,
				sectionCount: 1,
				onConflict,
				onValidation: (errors) => {
					if (
						forms.get()[resolvedActiveKey]?.form === bridge.form &&
						bridge.form.state.values === submitted
					)
						showValidation(errors, new Set([resolvedActiveKey]))
				},
				onSaved: (result) => {
					setConflicted(false)
					latestRevision.current = result.managedRevision
					setEditingRevision(result.managedRevision)
					if (forms.get()[resolvedActiveKey]?.form === bridge.form)
						bridge.acceptSaved(
							recordAtPath(result.managedInput ?? {}, activeSection.path),
							submitted,
						)
				},
			})
		} catch {
			// The mutation owns failure feedback; keep the draft until confirmed.
		} finally {
			savingRef.current = false
			saveRevision.current++
		}
	}, [
		activeSection,
		activeState.submitting,
		clearValidation,
		editingRevision,
		forms,
		management.config,
		onConflict,
		owner,
		readOnly,
		resolvedActiveKey,
		saveConfig,
		showValidation,
	])

	// Both native section submits and the save-all action enter the same transaction.
	const save = useCallback(
		async (key?: string, revision = editingRevision) => {
			if (
				readOnly ||
				savingRef.current ||
				Object.values(forms.get()).some(({ form }) => hasInvalidSecretDraft(form.state.values))
			)
				return
			const submitted = sectionItems.flatMap((section) => {
				const bridge = forms.get()[section.key]
				return bridge
					? [{ section, bridge, state: bridge.form.state, patch: bridge.changes.get() }]
					: []
			})
			const targets =
				key === undefined ? submitted : submitted.filter(({ section }) => section.key === key)
			const writes = targets.filter(({ patch }) => patch.set || patch.remove?.length)
			if (
				writes.length === 0 ||
				writes.some(({ state }) => !state.canSubmit && !state.isSubmitting)
			)
				return
			if (key === undefined && submitted.some(({ state }) => state.isSubmitting)) return
			const patch = buildCombinedConfigPatch(writes)
			const unchanged = () =>
				targets.every(
					({ section, bridge, state }) =>
						forms.get()[section.key]?.form === bridge.form &&
						bridge.form.state.values === state.values,
				)
			const request = () =>
				management.config.patch(owner, patch, { expectedManagedRevision: revision })
			savingRef.current = true
			saveRevision.current++
			clearValidation()
			try {
				await saveConfig({
					request,
					all: key === undefined,
					sectionCount: writes.length,
					onConflict,
					onValidation: (errors) => {
						if (!unchanged()) return
						showValidation(errors, new Set(writes.map(({ section }) => section.key)))
					},
					onSaved: (result) => {
						setConflicted(false)
						latestRevision.current = result.managedRevision
						setEditingRevision(result.managedRevision)
						for (const { section, bridge, state } of targets) {
							if (forms.get()[section.key]?.form === bridge.form)
								bridge.acceptSaved(
									recordAtPath(result.managedInput ?? {}, section.path),
									state.values,
								)
						}
					},
				})
			} catch {
				// The mutation owns transport failure recovery and notification.
			} finally {
				savingRef.current = false
				saveRevision.current++
			}
		},
		[
			clearValidation,
			editingRevision,
			forms,
			management,
			onConflict,
			owner,
			readOnly,
			saveConfig,
			sectionItems,
			showValidation,
		],
	)
	const saveAll = useCallback(() => save(), [save])
	const saveRef = useRef(saveAll)
	saveRef.current = saveAll
	const editor = useMemo(() => {
		let facts: readonly unknown[] = []
		let revision = 0
		return {
			isWritePending: () => savingRef.current,
			getState: () => {
				const current = Object.entries(forms.get()).flatMap(([key, { form }]) => [
					key,
					form,
					form.state.values,
				])
				if (
					current.length !== facts.length ||
					current.some((value, index) => value !== facts[index])
				) {
					facts = current
					revision++
				}
				return {
					hasUnsavedChanges: Object.values(states.get()).some(({ dirty }) => dirty),
					token: `${revision}:${saveRevision.current}`,
				}
			},
			save: () => saveRef.current(),
		}
	}, [forms, states])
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
	}, [dirtySections.length, workspace])

	useHotkeys(
		active
			? [
					[
						PLUGIN_DETAIL_HOTKEYS.saveCurrentConfig,
						(event: KeyboardEvent) => {
							event.preventDefault()
							void saveAll()
						},
					],
					[
						PLUGIN_DETAIL_HOTKEYS.saveAllConfig,
						(event: KeyboardEvent) => {
							event.preventDefault()
							void saveAll()
						},
					],
				]
			: [],
		[],
		true,
	)

	if (!activeSection)
		return (
			<Group gap="xs">
				{modeControl}
				<Text size="sm" c="dimmed">
					{m['config.hiddenSections']({}, opts)}
				</Text>
			</Group>
		)

	const hasMultipleSections = sectionItems.length > 1
	const useRail = hasMultipleSections && shouldUseSectionRail(sectionNavItems)

	return (
		<Box
			component="fieldset"
			disabled={readOnly}
			className="plx-pluginWorkbench__configForm"
			style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
		>
			{readOnly || !snapshot.ok || snapshot.shadowedPaths.length > 0 ? (
				<div className="plx-pluginWorkbench__configNotices">
					{readOnly ? (
						<Text size="xs" c="dimmed">
							{m['config.readonlyNotice']({}, opts)}
						</Text>
					) : null}
					{!snapshot.ok ? (
						<Text size="xs" c="red">
							{m['config.invalidNotice']({ message: snapshot.message }, opts)}
						</Text>
					) : null}
					{snapshot.shadowedPaths.length > 0 ? (
						<Text size="xs" c="dimmed">
							{m['config.shadowedNotice']({}, opts)}
						</Text>
					) : null}
				</div>
			) : null}
			{hasSecrets && vault?.writable && !vault.unlocked ? (
				<Alert color="yellow" role="status">
					{m['config.unlockVault']({}, opts)}
				</Alert>
			) : null}
			<ValidationSummary messages={validationSummary} />
			{dirtySections.length > 0 && (conflicted || newerRevision) && (
				<Alert color="yellow" title={m['config.conflictTitle']({}, opts)} mb="xs">
					<Text size="sm">{m['config.conflictFormBody']({}, opts)}</Text>
					<Group gap="xs" mt="xs">
						<Button
							size="xs"
							variant="default"
							disabled={!newerRevision || saving}
							onClick={() => {
								clearValidation()
								for (const bridge of Object.values(forms.get())) bridge.reset()
								setEditingRevision(snapshot.managedRevision)
								setConflicted(false)
							}}
						>
							{m['config.discardAndReload']({}, opts)}
						</Button>
						<Button
							size="xs"
							disabled={!newerRevision || !canSaveAll || saving}
							onClick={() => void save(undefined, snapshot.managedRevision)}
						>
							{m['config.resubmitLatest']({}, opts)}
						</Button>
					</Group>
				</Alert>
			)}
			{active ? (
				<Box className="plx-pluginWorkbench__configToolbar">
					<ConfigActionDock
						activeLabel={activeSection.label}
						activeState={activeState}
						dirtySections={dirtyEntries}
						pendingDiffsAtom={pendingDiffsAtom}
						hasMultipleSections={hasMultipleSections}
						savingScope={saving ? (variables?.all ? 'all' : 'current') : undefined}
						canSaveAll={canSaveAll}
						canRestoreInheritance={canRestoreInheritance}
						overridesOnly={overridesOnly}
						modeControl={modeControl}
						onToggleOverridesOnly={toggleOverridesOnly}
						onSelectSection={setActiveKey}
						onResetSection={resetSection}
						onSubmitCurrent={submitCurrent}
						onSubmitAll={() => void saveAll()}
						onResetCurrent={resetCurrent}
						onRestoreInheritance={() => void restoreInheritance()}
					/>
				</Box>
			) : null}

			{hasMultipleSections ? (
				<ConfigSectionStrip
					sections={sectionNavItems}
					activeKey={resolvedActiveKey}
					onSelect={setActiveKey}
					compactFallback={useRail}
				/>
			) : null}

			<div className="plx-pluginWorkbench__configBody" data-has-rail={useRail ? 'true' : undefined}>
				{useRail ? (
					<ConfigSectionRail
						sections={sectionNavItems}
						activeKey={resolvedActiveKey}
						onSelect={setActiveKey}
					/>
				) : null}

				<div className="plx-pluginWorkbench__configMain">
					{sectionItems.map((section) => {
						const isActive = section.key === resolvedActiveKey
						const jump = isActive && pendingJump?.sectionKey === section.key ? pendingJump : null
						return (
							<div
								key={section.key}
								className="plx-pluginWorkbench__configSectionPane"
								style={{ display: isActive ? 'flex' : 'none' }}
							>
								<ConfigTabContent
									onSubmit={save}
									onDraftChange={clearSummary}
									displayName={displayName}
									fields={section.fields}
									savedValue={section.savedValue}
									secretFields={{
										secrets: snapshot.secrets.flatMap((secret) =>
											pathStartsWith(secret.path, section.path)
												? [
														{
															...secret,
															path: secret.path.slice(section.path.length),
														},
													]
												: [],
										),
										shadowedPaths: snapshot.shadowedPaths
											.filter((path) => pathStartsWith(path, section.path))
											.map((path) => path.slice(section.path.length)),
										writable:
											!readOnly &&
											snapshot.mode !== 'declared-only' &&
											!!vault?.writable &&
											vault.unlocked,
										preferSaved: snapshot.mode === 'saved-first',
										effectiveInput: recordAtPath(snapshot.effectiveInput, section.path),
									}}
									saving={saving}
									tabKey={section.key}
									showToc={active && isActive}
									overridesOnly={overridesOnly}
									onDisableOverridesOnly={disableOverridesOnly}
									registerForm={registerForm}
									searchEntries={searchEntries}
									onSelectSearchEntry={handleSelectSearchEntry}
									pendingFieldJump={jump}
									onPendingFieldJumpHandled={clearPendingJump}
								/>
							</div>
						)
					})}
				</div>
			</div>
		</Box>
	)
}

function countLeafFields(fields: readonly FieldNode[]): number {
	let count = 0
	for (const field of fields) {
		if (field.kind === 'object') count += countLeafFields(field.fields)
		else count += 1
	}
	return count
}

function collectSearchEntries(
	fields: readonly FieldNode[],
	sectionKey: string,
	sectionLabelText: string,
	prefix = '',
): ConfigSearchEntry[] {
	const entries: ConfigSearchEntry[] = []
	for (const field of fields) {
		const fieldName = field.name ?? field.path
		const fieldPath = prefix ? (fieldName ? `${prefix}.${fieldName}` : prefix) : fieldName
		if (fieldPath) {
			entries.push({
				sectionKey,
				sectionLabel: sectionLabelText,
				fieldPath,
				fieldName,
				label: field.meta.label ?? fieldName,
				description: field.meta.description,
			})
		}
		if (field.kind === 'object') {
			entries.push(...collectSearchEntries(field.fields, sectionKey, sectionLabelText, fieldPath))
		}
	}
	return entries
}

function recordAtPath(record: Record<string, unknown>, path: readonly string[]) {
	let value: unknown = record
	for (const segment of path) {
		value = isRecord(value) && Object.hasOwn(value, segment) ? value[segment] : undefined
	}
	return isRecord(value) ? value : EMPTY_INPUT
}

function buildCombinedConfigPatch(
	submissions: readonly { section: SectionItem; patch: ConfigPatch }[],
): ConfigPatch {
	const set: Record<string, unknown> = {}
	const remove: (readonly string[])[] = []
	for (const { section, patch } of submissions) {
		if (patch.set) Object.assign(ensureRecordAtPath(set, section.path), patch.set)
		for (const path of patch.remove ?? []) remove.push([...section.path, ...path])
	}
	return {
		...(Object.keys(set).length > 0 ? { set } : {}),
		...(remove.length > 0 ? { remove } : {}),
	}
}

function ensureRecordAtPath(root: Record<string, unknown>, path: readonly string[]) {
	let current = root
	for (const segment of path) {
		const next = isRecord(current[segment]) ? current[segment] : {}
		current[segment] = next
		current = next
	}
	return current
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

const SENSITIVE_FIELD_RE =
	/(?:^|[_.-])(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key)$/i

function computePendingFieldDiffs(
	fields: readonly FieldNode[],
	patch: ConfigPatch,
	baseline: Record<string, unknown>,
): PendingFieldDiff[] {
	const diffs: PendingFieldDiff[] = []
	const setPathKeys = new Set<string>()

	const walkSet = (record: Record<string, unknown>, prefix: readonly string[]) => {
		for (const [key, value] of Object.entries(record)) {
			const nextPath = [...prefix, key]
			const node = findFieldNode(fields, nextPath)
			if (node?.kind === 'object' && isRecord(value) && Object.keys(value).length > 0) {
				walkSet(value, nextPath)
				continue
			}
			setPathKeys.add(JSON.stringify(nextPath))
			diffs.push({
				path: nextPath.join('.'),
				label: node?.meta.label,
				sensitive: isSensitiveField(node, nextPath),
				kind: 'set',
				before: readNestedValue(baseline, nextPath),
				after: value,
			})
		}
	}

	if (patch.set) walkSet(patch.set, [])

	for (const removePath of patch.remove ?? []) {
		if (hasAtomicSetAncestorOrSelf(removePath, setPathKeys)) continue
		const node = findFieldNode(fields, removePath)
		diffs.push({
			path: removePath.join('.'),
			label: node?.meta.label,
			sensitive: isSensitiveField(node, removePath),
			kind: 'remove',
			before: readNestedValue(baseline, removePath),
		})
	}

	return diffs
}

function hasAtomicSetAncestorOrSelf(
	path: readonly string[],
	setPathKeys: ReadonlySet<string>,
): boolean {
	for (let length = 1; length <= path.length; length++) {
		if (setPathKeys.has(JSON.stringify(path.slice(0, length)))) return true
	}
	return false
}

function findFieldNode(
	fields: readonly FieldNode[],
	path: readonly string[],
): FieldNode | undefined {
	let currentNodes: readonly FieldNode[] = fields
	let matched: FieldNode | undefined
	for (let index = 0; index < path.length; index++) {
		const segment = path[index]
		const next = currentNodes.find((node) => node.name === segment)
		if (!next) return undefined
		matched = next
		if (index < path.length - 1) {
			if (next.kind === 'object') currentNodes = next.fields
			else if (next.kind === 'record' && next.value)
				currentNodes = [{ ...next.value, name: path[index + 1] }]
			else if (next.kind === 'union') {
				const unionNodes: FieldNode[] = []
				for (const { key, node } of [
					...next.sharedFields,
					...next.branches.flatMap(({ fields: branchFields }) => branchFields),
				]) {
					unionNodes.push({ ...node, name: key })
				}
				currentNodes = unionNodes
			} else return next
		}
	}
	return matched
}

function isSensitiveField(node: FieldNode | undefined, path: readonly string[]): boolean {
	if (node?.kind === 'secret' || (node?.kind === 'string' && node.control === 'password'))
		return true
	const lastSegment = path.at(-1) ?? ''
	if (node && node.kind !== 'string') return false
	return SENSITIVE_FIELD_RE.test(lastSegment)
}

function readNestedValue(record: Record<string, unknown>, path: readonly string[]): unknown {
	let current: unknown = record
	for (const segment of path) {
		if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined
		current = current[segment]
	}
	return current
}

function pathStartsWith(path: readonly string[], prefix: readonly string[]): boolean {
	return prefix.length <= path.length && prefix.every((key, index) => key === path[index])
}

function hasVisibleField(field: FieldNode): boolean {
	if (field.meta.hidden) return false
	if (field.kind === 'object') return field.fields.some(hasVisibleField)
	return true
}
