import { Box, ScrollArea } from '@mantine/core'
import { createAtom, useSelector } from '@tanstack/react-store'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FieldNode } from 'valibot-form'
import {
	AutoForm,
	buildEditableConfigPatch,
	prepareEditableConfigFields,
	type AutoFormOptions,
	useAutoFormCtx,
} from 'valibot-form/web'

import { FormToc, type ConfigSearchEntry } from './components/FormToc'
import type { ConfigSectionForm } from './useConfigForms'
import { makeFieldAnchorPrefix, makeSectionAnchorPrefix } from './configAnchors'
import { ManagedBooleanField } from './ManagedBooleanField'

const configRenderers = { boolean: ManagedBooleanField }

export function ConfigTabContent({
	displayName,
	fields,
	savedValue,
	saving,
	showToc = true,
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
	fields: readonly FieldNode[]
	savedValue: Record<string, unknown>
	saving: boolean
	showToc?: boolean
	tabKey: string
	onSubmit: (key: string) => Promise<void>
	onDraftChange: () => void
	registerForm: (key: string, form: ConfigSectionForm) => () => void
	searchEntries?: readonly ConfigSearchEntry[]
	onSelectSearchEntry?: (entry: ConfigSearchEntry) => void
	pendingFieldJump?: { fieldPath: string; fieldName: string; label: string; nonce: number } | null
	onPendingFieldJumpHandled?: () => void
}) {
	const initialValue = useMemo(() => savedValue, [savedValue])
	// Keep reset and React options aligned while the query publishes the saved configuration.
	// External input changes refresh only clean forms; drafts keep their original baseline.
	const [baseline, setBaseline] = useState(initialValue)
	const [scrollHost, setScrollHost] = useState<HTMLDivElement | null>(null)
	const setViewport = useCallback((node: HTMLDivElement | null) => {
		if (node) node.dataset.configScrollRoot = 'true'
		setScrollHost(node)
	}, [])
	const editableFields = useMemo(
		() => prepareEditableConfigFields(fields, baseline),
		[fields, baseline],
	)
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
				onSubmit: () => onSubmit(tabKey),
			}) satisfies AutoFormOptions<Record<string, unknown>>,
		[baseline, onDraftChange, onSubmit, tabKey],
	)

	useEffect(() => {
		if (!pendingFieldJump || !scrollHost) return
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
				const top = targetBox.top - hostBox.top + scrollHost.scrollTop - scrollMarginTop
				scrollHost.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
				target.setAttribute('data-config-anchor-flash', 'true')
				window.setTimeout(() => {
					if (target.getAttribute('data-config-anchor-flash') === 'true') {
						target.removeAttribute('data-config-anchor-flash')
					}
				}, 1100)
			}
			onPendingFieldJumpHandled?.()
		})
		return () => cancelAnimationFrame(frame)
	}, [fieldIdPrefix, onPendingFieldJumpHandled, pendingFieldJump, scrollHost])

	return (
		<AutoForm
			fields={editableFields}
			formOpts={opts}
			renderers={configRenderers}
			formProps={{ className: 'plx-pluginWorkbench__configSectionForm' }}
		>
			<RegisterForm
				fields={fields}
				tabKey={tabKey}
				registerForm={registerForm}
				saving={saving}
				setBaseline={setBaseline}
				incomingValue={initialValue}
			/>
			{showToc ? (
				<FormToc
					sectionIdPrefix={sectionIdPrefix}
					fieldIdPrefix={fieldIdPrefix}
					scrollHost={scrollHost}
					scrollHostVersion={0}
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
					<AutoForm.Fields sectionIdPrefix={sectionIdPrefix} fieldIdPrefix={fieldIdPrefix} />
				</Box>
			</ScrollArea>
		</AutoForm>
	)
}

function RegisterForm({
	fields,
	setBaseline,
	incomingValue,
	saving,
	tabKey,
	registerForm,
}: {
	fields: readonly FieldNode[]
	saving: boolean
	tabKey: string
	registerForm: (key: string, form: ConfigSectionForm) => () => void
	setBaseline: (values: Record<string, unknown>) => void
	incomingValue: Record<string, unknown>
}): null {
	const { form, reset, defaultValues } = useAutoFormCtx()
	const latestSaved = useRef(incomingValue)
	const changes = useMemo(
		() =>
			createAtom(() => {
				const { values, isDirty } = form.store.get()
				return isDirty ? buildEditableConfigPatch(fields, values, defaultValues) : {}
			}),
		[defaultValues, fields, form],
	)
	const dirty = useSelector(changes, (patch) => Boolean(patch.set || patch.remove?.length))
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
