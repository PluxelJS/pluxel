import { m } from '#i18n/messages'
import { Box, Button, ScrollArea, Text } from '@mantine/core'
import type { PluginConfigChange } from '@pluxel/core'
import { createAtom, useSelector } from '@tanstack/react-store'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FieldNode } from 'valibot-form'
import {
	AutoForm,
	buildEditableConfigPatch,
	editableConfigPaths,
	hasInvalidSecretDraft,
	type SecretFieldOptions,
	prepareEditableConfigFields,
	type AutoFormOptions,
	useAutoFormContext,
} from 'valibot-form/web'

import { useOptionalAppLocale } from '../../frames/AppLocaleProvider'
import { FormToc, type ConfigSearchEntry } from './components/FormToc'
import type { ConfigSectionForm } from './useConfigForms'
import { makeFieldAnchorPrefix, makeSectionAnchorPrefix } from './configAnchors'
import { ManagedBooleanField } from './ManagedBooleanField'

const configRenderers = { boolean: ManagedBooleanField }
const EMPTY_PATCH: PluginConfigChange = {}
const EMPTY_PATHS: readonly (readonly string[])[] = []
const EMPTY_FIELDS: readonly FieldNode[] = []

export function ConfigTabContent({
	displayName,
	secretFields,
	fields,
	savedValue,
	saving,
	readOnly = false,
	showToc = true,
	overridesOnly = false,
	onDisableOverridesOnly,
	tabKey,
	registerForm,
	onSubmit,
	onDraftChange,
	searchEntries,
	onSelectSearchEntry,
	pendingFieldJump,
	onPendingFieldJumpHandled,
}: {
	displayName: string
	secretFields?: SecretFieldOptions
	fields: readonly FieldNode[]
	savedValue: Record<string, unknown>
	saving: boolean
	readOnly?: boolean
	showToc?: boolean
	overridesOnly?: boolean
	onDisableOverridesOnly?: () => void
	tabKey: string
	onSubmit: (key: string) => Promise<void>
	onDraftChange: () => void
	registerForm: (key: string, form: ConfigSectionForm) => () => void
	searchEntries?: readonly ConfigSearchEntry[]
	onSelectSearchEntry?: (entry: ConfigSearchEntry) => void
	pendingFieldJump?: { fieldPath: string; fieldName: string; label: string; nonce: number } | null
	onPendingFieldJumpHandled?: () => void
}) {
	const locale = useOptionalAppLocale()
	const i18nOpts = { locale }
	const initialValue = useMemo(() => savedValue, [savedValue])
	// Keep reset and React options aligned while the query publishes the saved configuration.
	// External input changes refresh only clean forms; drafts keep their original baseline.
	const [baseline, setBaseline] = useState(initialValue)
	const [scrollHost, setScrollHost] = useState<HTMLDivElement | null>(null)
	const changesRef = useRef<{ get(): PluginConfigChange } | null>(null)
	const [dirtyPathSignature, setDirtyPathSignature] = useState('')
	const setViewport = useCallback((node: HTMLDivElement | null) => {
		if (node) node.dataset.configScrollRoot = 'true'
		setScrollHost(node)
	}, [])
	const editableFields = useMemo(
		() => prepareEditableConfigFields(fields, baseline, { locale }),
		[fields, baseline, locale],
	)
	const savedOverridePaths = useMemo(
		() =>
			overridesOnly
				? [
						...editableConfigPaths(fields, baseline),
						...(secretFields?.secrets
							.filter(({ source }) => source === 'saved')
							.map(({ path }) => path) ?? []),
					]
				: EMPTY_PATHS,
		[baseline, fields, overridesOnly, secretFields?.secrets],
	)
	const dirtyPaths = useMemo(() => {
		if (!overridesOnly) return EMPTY_PATHS
		if (dirtyPathSignature) {
			return dirtyPathSignature.split('\0').map((item) => JSON.parse(item) as readonly string[])
		}
		return collectPatchPaths(changesRef.current?.get() ?? EMPTY_PATCH)
	}, [dirtyPathSignature, overridesOnly])
	const displayedFields = useMemo(() => {
		if (!overridesOnly) return editableFields
		const activePaths =
			dirtyPaths.length > 0 ? [...savedOverridePaths, ...dirtyPaths] : savedOverridePaths
		if (activePaths.length === 0) return EMPTY_FIELDS
		return filterFieldsByPaths(editableFields, activePaths)
	}, [dirtyPaths, editableFields, overridesOnly, savedOverridePaths])
	const tocVersionRef = useRef(0)
	const prevDisplayedRef = useRef(displayedFields)
	if (prevDisplayedRef.current !== displayedFields) {
		prevDisplayedRef.current = displayedFields
		tocVersionRef.current += 1
	}
	const anchorScope = useId()
	const sectionIdPrefix = `${anchorScope}-${makeSectionAnchorPrefix(displayName, tabKey)}`
	const fieldIdPrefix = `${anchorScope}-${makeFieldAnchorPrefix(displayName, tabKey)}`
	const opts = useMemo(
		() =>
			({
				defaultValues: baseline,
				canSubmitWhenInvalid: true,
				listeners: {
					// Field bindings clear their own errors; a summary can depend on any field.
					onChange: onDraftChange,
				},
				onSubmit: ({ value }) => (hasInvalidSecretDraft(value) ? undefined : onSubmit(tabKey)),
			}) satisfies AutoFormOptions<Record<string, unknown>>,
		[baseline, onDraftChange, onSubmit, tabKey],
	)

	useEffect(() => {
		if (!pendingFieldJump || !scrollHost) return
		let flashTimer: number | undefined
		const frame = requestAnimationFrame(() => {
			const anchors = Array.from(scrollHost.querySelectorAll<HTMLElement>('[data-config-anchor]'))
			const target =
				anchors.find((el) => {
					const label = el.getAttribute('data-config-anchor-label')
					const fieldDomId = el.getAttribute('data-config-anchor-field-id')
					return (
						el.id === `${fieldIdPrefix}${pendingFieldJump.fieldPath}` ||
						fieldDomId?.endsWith(`-${pendingFieldJump.fieldName}`) ||
						label === pendingFieldJump.label
					)
				}) ??
				scrollHost.querySelector<HTMLElement>(
					`[name="${CSS.escape ? CSS.escape(pendingFieldJump.fieldPath) : pendingFieldJump.fieldPath}"]`,
				)
			if (target) {
				const scrollMarginTop =
					Number.parseFloat(getComputedStyle(target).scrollMarginTop || '0') || 0
				const targetBox = target.getBoundingClientRect()
				const hostBox = scrollHost.getBoundingClientRect()
				const clampedTop = Math.max(
					0,
					targetBox.top - hostBox.top + scrollHost.scrollTop - scrollMarginTop,
				)
				if (typeof scrollHost.scrollTo === 'function') {
					scrollHost.scrollTo({ top: clampedTop, behavior: 'smooth' })
				} else {
					scrollHost.scrollTop = clampedTop
				}
				target.setAttribute('data-config-anchor-flash', 'true')
				flashTimer = window.setTimeout(() => {
					if (target.getAttribute('data-config-anchor-flash') === 'true') {
						target.removeAttribute('data-config-anchor-flash')
					}
				}, 1100)
			}
			onPendingFieldJumpHandled?.()
		})
		return () => {
			cancelAnimationFrame(frame)
			if (flashTimer !== undefined) window.clearTimeout(flashTimer)
		}
	}, [fieldIdPrefix, onPendingFieldJumpHandled, pendingFieldJump, scrollHost])

	return (
		<AutoForm
			fields={displayedFields}
			formOptions={opts}
			locale={locale}
			renderers={configRenderers}
			secretFields={secretFields}
			formProps={{ className: 'plx-pluginWorkbench__configSectionForm' }}
		>
			<RegisterForm
				fields={fields}
				tabKey={tabKey}
				registerForm={registerForm}
				saving={saving}
				setBaseline={setBaseline}
				incomingValue={initialValue}
				effectiveInput={secretFields?.effectiveInput}
				overridesOnly={overridesOnly}
				changesRef={changesRef}
				onDirtyPathSignatureChange={setDirtyPathSignature}
			/>
			{showToc ? (
				<FormToc
					sectionIdPrefix={sectionIdPrefix}
					fieldIdPrefix={fieldIdPrefix}
					scrollHost={scrollHost}
					scrollHostVersion={tocVersionRef.current}
					searchEntries={searchEntries}
					activeSectionKey={tabKey}
					onSelectSearchEntry={onSelectSearchEntry}
				/>
			) : null}
			<ScrollArea
				type="auto"
				scrollbarSize={10}
				offsetScrollbars
				className="plx-pluginWorkbench__configScrollArea"
				viewportRef={setViewport}
			>
				<Box className="plx-pluginWorkbench__configFieldsContainer">
					{overridesOnly && displayedFields.length === 0 ? (
						<div className="plx-pluginWorkbench__filterEmpty" role="status">
							<Text size="xs" c="dimmed">
								{m['config.filterOverridesEmpty']({}, i18nOpts)}
							</Text>
							{onDisableOverridesOnly ? (
								<Button
									type="button"
									size="compact-xs"
									variant="light"
									onClick={onDisableOverridesOnly}
								>
									{m['common.all']({}, i18nOpts)}
								</Button>
							) : null}
						</div>
					) : (
						<Box
							component="fieldset"
							disabled={readOnly}
							style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
						>
							<AutoForm.Fields sectionIdPrefix={sectionIdPrefix} fieldIdPrefix={fieldIdPrefix} />
						</Box>
					)}
				</Box>
			</ScrollArea>
		</AutoForm>
	)
}

function RegisterForm({
	fields,
	setBaseline,
	incomingValue,
	effectiveInput,
	saving,
	tabKey,
	registerForm,
	overridesOnly,
	changesRef,
	onDirtyPathSignatureChange,
}: {
	fields: readonly FieldNode[]
	saving: boolean
	tabKey: string
	registerForm: (key: string, form: ConfigSectionForm) => () => void
	setBaseline: (values: Record<string, unknown>) => void
	incomingValue: Record<string, unknown>
	effectiveInput?: Readonly<Record<string, unknown>>
	overridesOnly: boolean
	changesRef: React.MutableRefObject<{ get(): PluginConfigChange } | null>
	onDirtyPathSignatureChange: (signature: string) => void
}): null {
	const { form, reset, defaultValues } = useAutoFormContext()
	const latestSaved = useRef(incomingValue)
	const changes = useMemo(
		() =>
			createAtom(() => {
				const { values, isDirty } = form.store.get()
				return isDirty
					? buildEditableConfigPatch(fields, values, defaultValues, effectiveInput)
					: {}
			}),
		[defaultValues, effectiveInput, fields, form],
	)
	changesRef.current = changes
	const invalidSecret = useSelector(form.store, ({ values }) => hasInvalidSecretDraft(values))
	const dirty =
		useSelector(changes, (patch) => Boolean(patch.set || patch.remove?.length)) || invalidSecret
	const dirtyPathSignature = useSelector(changes, (patch) =>
		overridesOnly
			? collectPatchPaths(patch)
					.map((path) => JSON.stringify(path))
					.sort()
					.join('\0')
			: '',
	)
	useEffect(() => {
		onDirtyPathSignatureChange(dirtyPathSignature)
	}, [dirtyPathSignature, onDirtyPathSignatureChange])
	useEffect(() => {
		latestSaved.current = incomingValue
	}, [incomingValue])
	useEffect(() => {
		if (!saving && !dirty && latestSaved.current !== defaultValues) {
			setBaseline(latestSaved.current)
			reset(latestSaved.current)
		}
	}, [defaultValues, dirty, incomingValue, reset, saving, setBaseline])

	useEffect(() => {
		return registerForm(tabKey, {
			form,
			baseline: defaultValues,
			changes,
			reset: () => {
				setBaseline(latestSaved.current)
				reset(latestSaved.current)
			},
			acceptSaved: (values, submitted) => {
				latestSaved.current = values
				setBaseline(values)
				if (form.state.values === submitted) reset(values)
			},
		})
	}, [changes, defaultValues, form, registerForm, reset, setBaseline, tabKey])

	return null
}

function collectPatchPaths(patch: PluginConfigChange): (readonly string[])[] {
	const paths: (readonly string[])[] = []
	if (patch.remove) {
		for (const path of patch.remove) paths.push(path)
	}
	if (patch.set) {
		collectRecordPaths(patch.set, [], paths)
	}
	return paths
}

function collectRecordPaths(
	record: Record<string, unknown>,
	prefix: readonly string[],
	out: (readonly string[])[],
) {
	const entries = Object.entries(record)
	if (entries.length === 0 && prefix.length > 0) {
		out.push(prefix)
		return
	}
	for (const [key, value] of entries) {
		const nextPath = [...prefix, key]
		if (isPlainRecord(value)) {
			collectRecordPaths(value, nextPath, out)
		} else {
			out.push(nextPath)
		}
	}
}

function filterFieldsByPaths(
	nodes: readonly FieldNode[],
	activePaths: readonly (readonly string[])[],
	parentPath: readonly string[] = [],
): FieldNode[] {
	const filtered: FieldNode[] = []
	for (const node of nodes) {
		const currentPath = node.name !== undefined ? [...parentPath, node.name] : parentPath
		if (node.kind === 'object') {
			const children = filterFieldsByPaths(node.fields, activePaths, currentPath)
			if (children.length > 0) {
				filtered.push({ ...node, fields: children })
			} else if (
				currentPath.length > 0 &&
				activePaths.some((path) => isPrefixOrEqual(path, currentPath))
			) {
				filtered.push(node)
			}
			continue
		}
		if (
			currentPath.length > 0 &&
			activePaths.some(
				(path) => isPrefixOrEqual(path, currentPath) || isPrefixOrEqual(currentPath, path),
			)
		) {
			filtered.push(node)
		}
	}
	return filtered
}

function isPrefixOrEqual(prefix: readonly string[], target: readonly string[]): boolean {
	return (
		prefix.length <= target.length && prefix.every((segment, index) => segment === target[index])
	)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}
