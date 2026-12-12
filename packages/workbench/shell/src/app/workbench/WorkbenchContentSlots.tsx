import { type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	ActionIcon,
	Alert,
	Button,
	Group,
	Loader,
	Modal,
	Stack,
	Text,
	Tooltip,
} from '@mantine/core'
import { IconRefresh } from '@tabler/icons-react'
import type {
	WorkbenchContentActionOutcome,
	WorkbenchContentActionPresentation,
	WorkbenchContentDataPresentation,
	WorkbenchContentPresentation,
} from '@pluxel/workbench/client'
import type {
	WorkbenchConfirmInput,
	WorkbenchNotificationInput,
} from '@pluxel/workbench/federation'
import type { RuntimeJsonValue } from '@pluxel/services/management/client'
import type { FieldNode } from 'valibot-form'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AutoForm, type AutoFormOptions } from 'valibot-form/web'
import type {
	WorkbenchContentController,
	WorkbenchContentDataState,
} from './WorkbenchContentController'
import {
	mapServerValidationIssues,
	mountedFieldNames,
	ServerValidationSummary,
} from '../forms/serverValidation'
import { useOptionalAppLocale } from '../frames/AppLocaleProvider'

const MAX_VISIBLE_ITEMS = 100
const MAX_INLINE_TEXT = 256
const MAX_BLOCK_TEXT = 4_096

export type WorkbenchContentInteraction = Readonly<{
	presentation: WorkbenchContentPresentation
	controller: WorkbenchContentController
	confirm(input: WorkbenchConfirmInput): Promise<boolean>
	notify(input: WorkbenchNotificationInput): void
}>

export function WorkbenchContentSlot({
	slotKey,
	display,
	interaction,
	state,
}: {
	slotKey: string
	display: 'inline' | 'block'
	interaction: WorkbenchContentInteraction | null
	state: WorkbenchContentDataState
}): ReactNode {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const slot = interaction?.presentation.slots.find((candidate) => candidate.key === slotKey)
	if (!interaction || !slot) {
		return display === 'inline' ? (
			<span className="plx-workbenchContent__slotUnavailable">
				{m['content.slotUnavailable']({}, opts)}
			</span>
		) : (
			<Alert color="gray" variant="light">
				{m['content.slotUnavailableDetail']({}, opts)}
			</Alert>
		)
	}
	if (slot.kind === 'data') {
		return (
			<ContentDataSlot
				locale={locale}
				retry={interaction.controller.retry}
				slot={slot}
				state={state}
			/>
		)
	}
	return <ContentActionSlot interaction={interaction} locale={locale} slot={slot} />
}

function ContentDataSlot({
	slot,
	state,
	retry,
	locale,
}: {
	slot: WorkbenchContentDataPresentation
	state: WorkbenchContentDataState
	retry(): Promise<void>
	locale: Locale
}) {
	const opts = { locale }
	const label = fieldLabel(slot.field, locale)
	const retryLabel = m['content.retry']({}, opts)
	const retryAriaLabel = m['content.retryLoad']({ label }, opts)

	if (slot.display === 'inline') {
		if (state.status === 'loading') {
			return (
				<span className="plx-workbenchContent__inlineStatus" role="status">
					<Loader size={12} /> {m['content.loading']({}, opts)}
				</span>
			)
		}
		if (state.status === 'error') {
			return (
				<span className="plx-workbenchContent__inlineStatus" role="alert">
					{m['content.dataUnavailable']({}, opts)}
					<button
						aria-label={retryAriaLabel}
						disabled={state.refreshing}
						onClick={() => void retry()}
						type="button"
					>
						{retryLabel}
					</button>
				</span>
			)
		}
		return (
			<span
				className="plx-workbenchContent__inlineValue"
				data-stale={state.stale || undefined}
				title={state.stale ? (state.message ?? m['content.dataStaleHint']({}, opts)) : undefined}
			>
				{formatInlineValue(slot.field, state.data?.[slot.key], locale)}
				{state.stale ? (
					<span className="plx-workbenchContent__staleMark">
						{m['content.dataStaleMark']({}, opts)}
					</span>
				) : null}
			</span>
		)
	}

	const refreshLabel = m['content.refreshData']({}, opts)

	return (
		<section className="plx-workbenchContent__dataSlot" aria-label={label}>
			{state.status === 'loading' ? (
				<div className="plx-workbenchContent__slotLoading" role="status">
					<Loader size="sm" /> {m['content.loadingData']({}, opts)}
				</div>
			) : null}
			{state.status === 'error' ? (
				<Alert color="red" title={m['content.dataLoadFailed']({}, opts)} variant="light">
					<Stack gap="xs">
						<Text size="sm">{state.message}</Text>
						<Button
							aria-label={retryAriaLabel}
							loading={state.refreshing}
							onClick={() => void retry()}
							size="xs"
							variant="light"
						>
							{retryLabel}
						</Button>
					</Stack>
				</Alert>
			) : null}
			{state.status === 'ready' ? (
				<>
					{state.stale ? (
						<Alert color="yellow" title={m['content.dataStaleTitle']({}, opts)} variant="light">
							<Group gap="sm" justify="space-between">
								<Text size="sm">{state.message}</Text>
								<Button
									aria-label={retryAriaLabel}
									loading={state.refreshing}
									onClick={() => void retry()}
									size="xs"
									variant="subtle"
								>
									{retryLabel}
								</Button>
							</Group>
						</Alert>
					) : null}
					<div className="plx-workbenchContent__dataCard">
						<div className="plx-workbenchContent__dataHeader">
							<div className="plx-workbenchContent__dataHeading">
								<strong>{label}</strong>
								{slot.field.meta.description ? <span>{slot.field.meta.description}</span> : null}
							</div>
							<Tooltip label={refreshLabel}>
								<ActionIcon
									aria-label={refreshLabel}
									className="plx-workbenchContent__dataRefresh"
									color="gray"
									loading={state.refreshing}
									onClick={() => void retry()}
									size="sm"
									type="button"
									variant="subtle"
								>
									<IconRefresh aria-hidden size={14} />
								</ActionIcon>
							</Tooltip>
						</div>
						<PortableValue field={slot.field} locale={locale} value={state.data?.[slot.key]} />
					</div>
				</>
			) : null}
		</section>
	)
}

function PortableValue({
	field,
	value,
	locale,
	depth = 0,
}: {
	field: FieldNode | null | undefined
	value: RuntimeJsonValue | undefined
	locale: Locale
	depth?: number
}): ReactNode {
	const opts = { locale }
	if (value === undefined || value === null)
		return <span className="plx-workbenchContent__empty">—</span>
	if (depth >= 8)
		return (
			<span className="plx-workbenchContent__empty">{m['content.depthTooDeep']({}, opts)}</span>
		)
	if (!field) return <GenericPortableValue depth={depth} locale={locale} value={value} />

	switch (field.kind) {
		case 'secret':
			return <span className="plx-workbenchContent__empty">••••</span>
		case 'string': {
			if (typeof value !== 'string') {
				return <GenericPortableValue depth={depth} locale={locale} value={value} />
			}
			return (
				<span className="plx-workbenchContent__scalar">
					{field.control === 'password' ? '••••••••' : boundedText(value, MAX_BLOCK_TEXT)}
				</span>
			)
		}
		case 'number':
			return typeof value === 'number' ? (
				<span className="plx-workbenchContent__scalar">{value}</span>
			) : (
				<GenericPortableValue depth={depth} locale={locale} value={value} />
			)
		case 'boolean':
			if (typeof value !== 'boolean') {
				return <GenericPortableValue depth={depth} locale={locale} value={value} />
			}
			return (
				<span className="plx-workbenchContent__scalar">
					{value ? m['content.boolYes']({}, opts) : m['content.boolNo']({}, opts)}
				</span>
			)
		case 'picklist':
			return (
				<span className="plx-workbenchContent__scalar">{picklistLabel(field, value, locale)}</span>
			)
		case 'array': {
			if (!Array.isArray(value))
				return <GenericPortableValue depth={depth} locale={locale} value={value} />
			if (value.length === 0)
				return (
					<span className="plx-workbenchContent__empty">{m['content.emptyItems']({}, opts)}</span>
				)
			const visible = value.slice(0, MAX_VISIBLE_ITEMS)
			return (
				<ol className="plx-workbenchContent__dataList">
					{visible.map((item, index) => (
						<li key={index}>
							<PortableValue depth={depth + 1} field={field.item} locale={locale} value={item} />
						</li>
					))}
					{value.length > visible.length ? (
						<li className="plx-workbenchContent__empty">
							{m['content.moreItems']({ count: value.length - visible.length }, opts)}
						</li>
					) : null}
				</ol>
			)
		}
		case 'record': {
			const record = portableRecord(value)
			if (!record) return <GenericPortableValue depth={depth} locale={locale} value={value} />
			return (
				<PortableRecord
					depth={depth}
					emptyLabel={m['content.emptyRecords']({}, opts)}
					locale={locale}
					record={record}
					valueField={field.value}
				/>
			)
		}
		case 'object': {
			const record = portableRecord(value)
			if (!record) return <GenericPortableValue depth={depth} locale={locale} value={value} />
			const visible = field.fields.filter((child) => child.name && !child.meta.hidden)
			if (visible.length === 0)
				return (
					<span className="plx-workbenchContent__empty">{m['content.emptyFields']({}, opts)}</span>
				)
			return (
				<dl className="plx-workbenchContent__dataGrid">
					{visible.map((child) => (
						<div key={child.name}>
							<dt>{fieldLabel(child, locale)}</dt>
							<dd>
								<PortableValue
									depth={depth + 1}
									field={child}
									locale={locale}
									value={record[child.name!]}
								/>
							</dd>
						</div>
					))}
				</dl>
			)
		}
		case 'union': {
			const record = portableRecord(value)
			if (!record) return <GenericPortableValue depth={depth} locale={locale} value={value} />
			const discriminatorValue = field.discriminator ? record[field.discriminator] : undefined
			const branch = field.branches.find(
				(candidate) => candidate.discriminatorValue === discriminatorValue,
			)
			const projected = [
				...field.sharedFields,
				...(field.discriminatorField ? [field.discriminatorField] : []),
				...(branch?.fields ?? []),
			]
			if (projected.length === 0)
				return <GenericPortableValue depth={depth} locale={locale} value={value} />
			return (
				<dl className="plx-workbenchContent__dataGrid">
					{projected.map((child) => (
						<div key={child.key}>
							<dt>{fieldLabel(child.node, locale)}</dt>
							<dd>
								<PortableValue
									depth={depth + 1}
									field={child.node}
									locale={locale}
									value={record[child.key]}
								/>
							</dd>
						</div>
					))}
				</dl>
			)
		}
		case 'unsupported':
			return (
				<span className="plx-workbenchContent__empty">{m['content.unsafeValue']({}, opts)}</span>
			)
	}
}

function PortableRecord({
	record,
	valueField,
	depth,
	emptyLabel,
	locale,
}: {
	record: Readonly<Record<string, RuntimeJsonValue>>
	valueField: FieldNode | null | undefined
	depth: number
	emptyLabel: string
	locale: Locale
}) {
	const opts = { locale }
	const entries = Object.entries(record)
	if (entries.length === 0) return <span className="plx-workbenchContent__empty">{emptyLabel}</span>
	const visible = entries.slice(0, MAX_VISIBLE_ITEMS)
	return (
		<dl className="plx-workbenchContent__dataGrid">
			{visible.map(([key, entry]) => (
				<div key={key}>
					<dt>{key}</dt>
					<dd>
						<PortableValue depth={depth + 1} field={valueField} locale={locale} value={entry} />
					</dd>
				</div>
			))}
			{entries.length > visible.length ? (
				<div>
					<dt>{m['content.moreLabel']({}, opts)}</dt>
					<dd>{m['content.moreItems']({ count: entries.length - visible.length }, opts)}</dd>
				</div>
			) : null}
		</dl>
	)
}

function GenericPortableValue({
	value,
	depth,
	locale,
}: {
	value: RuntimeJsonValue
	depth: number
	locale: Locale
}): ReactNode {
	const opts = { locale }
	if (depth >= 8)
		return (
			<span className="plx-workbenchContent__empty">{m['content.depthTooDeep']({}, opts)}</span>
		)
	if (typeof value === 'string') return boundedText(value, MAX_BLOCK_TEXT)
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (value === null) return <span className="plx-workbenchContent__empty">—</span>
	if (Array.isArray(value)) {
		return (
			<ol className="plx-workbenchContent__dataList">
				{value.slice(0, MAX_VISIBLE_ITEMS).map((item, index) => (
					<li key={index}>
						<GenericPortableValue depth={depth + 1} locale={locale} value={item} />
					</li>
				))}
			</ol>
		)
	}
	return (
		<PortableRecord
			depth={depth}
			emptyLabel={m['content.emptyFields']({}, opts)}
			locale={locale}
			record={portableRecord(value)!}
			valueField={undefined}
		/>
	)
}

function ContentActionSlot({
	slot,
	interaction,
	locale,
}: {
	slot: WorkbenchContentActionPresentation
	interaction: WorkbenchContentInteraction
	locale: Locale
}) {
	const [dialogOpen, setDialogOpen] = useState(false)
	const [dialogGeneration, setDialogGeneration] = useState(0)
	const execution = useActionExecution(slot, interaction, locale)
	const closeDialog = useCallback(() => {
		setDialogOpen(false)
		setDialogGeneration((value) => value + 1)
	}, [])
	const requestDialogClose = useCallback(() => {
		if (!execution.pending) closeDialog()
	}, [closeDialog, execution.pending])

	if (slot.input === 'none') {
		return (
			<div className="plx-workbenchContent__actionSlot">
				<Button
					color={slot.confirm ? 'red' : undefined}
					loading={execution.pending}
					onClick={() => void execution.run()}
				>
					{slot.label}
				</Button>
				<ActionFeedback feedback={execution.feedback} />
			</div>
		)
	}

	if (slot.input === 'embedded') {
		return (
			<div className="plx-workbenchContent__actionSlot plx-workbenchContent__actionForm">
				<ContentActionForm execution={execution} locale={locale} slot={slot} />
			</div>
		)
	}

	return (
		<div className="plx-workbenchContent__actionSlot">
			<Button color={slot.confirm ? 'red' : undefined} onClick={() => setDialogOpen(true)}>
				{slot.label}
			</Button>
			<ActionFeedback feedback={execution.feedback} />
			<Modal
				centered
				closeOnClickOutside={!execution.pending}
				closeOnEscape={!execution.pending}
				onClose={requestDialogClose}
				opened={dialogOpen}
				size="lg"
				title={slot.label}
				withCloseButton={!execution.pending}
			>
				{dialogOpen ? (
					<ContentActionForm
						execution={execution}
						key={dialogGeneration}
						locale={locale}
						onCancel={requestDialogClose}
						onSuccess={closeDialog}
						slot={slot}
					/>
				) : null}
			</Modal>
		</div>
	)
}

type ActionFeedback = Readonly<{ tone: 'success' | 'error'; message: string }> | null

type ActionExecution = Readonly<{
	pending: boolean
	feedback: ActionFeedback
	run(rawInput?: unknown): Promise<WorkbenchContentActionOutcome | null>
}>

function useActionExecution(
	slot: WorkbenchContentActionPresentation,
	interaction: WorkbenchContentInteraction,
	locale: Locale,
): ActionExecution {
	const mounted = useRef(true)
	const running = useRef(false)
	const [pending, setPending] = useState(false)
	const [feedback, setFeedback] = useState<ActionFeedback>(null)
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
		}
	}, [])

	const run = useCallback(
		async (rawInput?: unknown): Promise<WorkbenchContentActionOutcome | null> => {
			if (!mounted.current || running.current) return null
			const opts = { locale }
			running.current = true
			setPending(true)
			setFeedback(null)
			try {
				if (slot.confirm) {
					const confirmed = await interaction.confirm({
						title: slot.label,
						message: slot.confirm,
						confirmLabel: slot.label,
						cancelLabel: m['content.cancel']({}, opts),
						tone: 'danger',
					})
					if (!confirmed || !mounted.current) return null
				}
				const outcome = await interaction.controller.run(slot.key, rawInput)
				if (!mounted.current) return null
				if (outcome.ok === true) {
					const message = outcome.message ?? m['content.actionDone']({}, opts)
					setFeedback({ tone: 'success', message })
					if (outcome.message) {
						try {
							interaction.notify({ title: slot.label, message: outcome.message, tone: 'success' })
						} catch {
							// Inline feedback is authoritative; a host notification is best effort.
						}
					}
					return outcome
				}
				setFeedback({ tone: 'error', message: actionFailureMessage(outcome, locale) })
				return outcome
			} catch {
				if (!mounted.current) return null
				setFeedback({ tone: 'error', message: m['content.actionFailedRetry']({}, opts) })
				return null
			} finally {
				running.current = false
				if (mounted.current) setPending(false)
			}
		},
		[interaction, locale, slot],
	)

	return useMemo(() => ({ pending, feedback, run }), [feedback, pending, run])
}

function ContentActionForm({
	slot,
	execution,
	locale,
	onCancel,
	onSuccess,
}: {
	slot: WorkbenchContentActionPresentation
	execution: ActionExecution
	locale: Locale
	onCancel?: () => void
	onSuccess?: () => void
}) {
	const fields = slot.fields ?? []
	const opts = useMemo(
		() =>
			({
				defaultValues: {} as Record<string, unknown>,
				canSubmitWhenInvalid: true,
				listeners: {
					onChange: ({ formApi }) => {
						formApi.setErrorMap({ onServer: undefined })
					},
				},
				onSubmit: async ({ value, formApi }) => {
					formApi.setErrorMap({ onServer: { fields: {} } } as never)
					const outcome = await execution.run(value)
					if (!outcome || formApi.state.values !== value) return
					if (outcome.ok === true) {
						formApi.reset({})
						onSuccess?.()
						return
					}
					if (outcome.code === 'validation_failed') {
						formApi.setErrorMap({
							onServer: mapServerValidationIssues(outcome.issues, mountedFieldNames(formApi)),
						} as never)
					}
				},
			}) satisfies AutoFormOptions<Record<string, unknown>>,
		[execution, onSuccess],
	)

	return (
		<AutoForm
			fields={fields}
			formOptions={opts}
			locale={locale}
			formProps={{ 'aria-label': m['content.formAriaLabel']({ label: slot.label }, { locale }) }}
		>
			<Stack gap="md">
				<AutoForm.Fields sectionSpacing="md" />
				<ServerValidationSummary />
				<ActionFeedback feedback={execution.feedback} />
				<ContentActionFormButtons locale={locale} onCancel={onCancel} slot={slot} />
			</Stack>
		</AutoForm>
	)
}

function ContentActionFormButtons({
	slot,
	locale,
	onCancel,
}: {
	slot: WorkbenchContentActionPresentation
	locale: Locale
	onCancel?: () => void
}) {
	return (
		<AutoForm.Actions>
			{({ submitting }) => (
				<Group justify="flex-end">
					{onCancel ? (
						<Button disabled={submitting} onClick={onCancel} type="button" variant="default">
							{m['content.cancel']({}, { locale })}
						</Button>
					) : null}
					<Button color={slot.confirm ? 'red' : undefined} loading={submitting} type="submit">
						{slot.label}
					</Button>
				</Group>
			)}
		</AutoForm.Actions>
	)
}

function ActionFeedback({ feedback }: { feedback: ActionFeedback }) {
	if (!feedback) return null
	return (
		<Text
			aria-live={feedback.tone === 'error' ? 'assertive' : 'polite'}
			className="plx-workbenchContent__actionFeedback"
			c={feedback.tone === 'error' ? 'red' : 'green'}
			role={feedback.tone === 'error' ? 'alert' : 'status'}
			size="sm"
		>
			{feedback.message}
		</Text>
	)
}

function actionFailureMessage(
	outcome: Exclude<WorkbenchContentActionOutcome, { ok: true }>,
	locale: Locale,
): string {
	const opts = { locale }
	switch (outcome.code) {
		case 'rejected':
			return outcome.message
		case 'validation_failed':
			return m['content.checkFormFields']({}, opts)
		case 'busy':
			return m['content.actionBusy']({}, opts)
		case 'unknown_action':
			return m['content.actionStale']({}, opts)
		case 'invalid_input':
			return m['content.invalidPayload']({}, opts)
		case 'action_failed':
			return m['content.actionFailedRetry']({}, opts)
	}
}

function formatInlineValue(
	field: FieldNode,
	value: RuntimeJsonValue | undefined,
	locale: Locale,
): string {
	const opts = { locale }
	if (value === undefined || value === null) return '—'
	if (field.kind === 'string' && field.control === 'password') return '••••••••'
	if (field.kind === 'boolean')
		return value ? m['content.boolYes']({}, opts) : m['content.boolNo']({}, opts)
	if (field.kind === 'picklist') return picklistLabel(field, value, locale)
	if (typeof value === 'string') return boundedText(value, MAX_INLINE_TEXT)
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (Array.isArray(value)) return m['content.inlineItemsCount']({ count: value.length }, opts)
	return m['content.inlineFieldsCount'](
		{ count: Object.keys(value as Readonly<Record<string, RuntimeJsonValue>>).length },
		opts,
	)
}

function picklistLabel(
	field: Extract<FieldNode, { kind: 'picklist' }>,
	value: RuntimeJsonValue,
	locale: Locale,
): string {
	if (Array.isArray(value)) {
		const separator = locale.startsWith('zh') ? '\u3001' : ', '
		return value.map((item) => picklistLabel(field, item, locale)).join(separator)
	}
	if (typeof value !== 'string' && typeof value !== 'number') return '—'
	const entry = field.entries?.find((candidate) => candidate.value === value)
	return entry?.label ?? field.labels?.[String(value)] ?? String(value)
}

function fieldLabel(field: FieldNode, locale: Locale): string {
	return field.meta.label || field.name || m['content.defaultDataLabel']({}, { locale })
}

function boundedText(value: string, maximum: number): string {
	return value.length <= maximum ? value : `${value.slice(0, maximum)}…`
}

function portableRecord(
	value: RuntimeJsonValue,
): Readonly<Record<string, RuntimeJsonValue>> | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null
	return value as Readonly<Record<string, RuntimeJsonValue>>
}
