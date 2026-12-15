import { SecretFields } from '../internal/secretDraft'
import { readPath } from '../internal/fieldPath'
import { isRecord } from '../../../core/fieldInput'
import {
	ActionIcon,
	Button,
	Card,
	Group,
	Stack,
	Table,
	Text,
	Textarea,
	TextInput,
} from '@mantine/core'
import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from '@tabler/icons-react'
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { FormResetVersion } from '../internal/formContext'
import { useFormTexts } from '../internal/formTexts'
import {
	fieldContains,
	type FieldNode,
	type PicklistFieldNode,
	type RecordFieldNode,
} from '../../../core/fields'
import { FieldChrome } from '../chrome/FieldChrome'
import { useFieldRenderer } from '../internal/fieldRendererContext'
import { cleanProps } from '../../utils/propHelpers'
import { PendingScalar } from './controls/PendingScalar'
import {
	joinErrorMessages,
	normalizeErrorMessages,
	type RendererProps,
	triggerFormBlur,
	triggerFormEvents,
} from './types'
import { tweakNestedNode } from './nested'

type ValueKind = FieldNode['kind'] | 'json' | null

type RecordRow = {
	id: string
	key: string
}

function resolvePicklistDefault(meta?: PicklistFieldNode | null): unknown {
	if (meta?.entries?.length) return meta.entries[0].value
	if (meta?.options?.length) return meta.options[0]
	return ''
}

function resolveDefaultValueForNode(node?: FieldNode | null): unknown {
	if (!node) return ''
	switch (node.kind) {
		case 'secret':
			return undefined
		case 'string':
			return ''
		case 'number':
			return 0
		case 'boolean':
			return false
		case 'picklist':
			return resolvePicklistDefault(node)
		case 'array':
			return []
		case 'object':
		case 'record':
		case 'union':
			return {}
		default:
			return ''
	}
}

function resolveDefaultValueForKind(
	kind: ValueKind,
	picklistMeta?: PicklistFieldNode | null,
): unknown {
	switch (kind) {
		case 'string':
			return ''
		case 'number':
			return 0
		case 'boolean':
			return false
		case 'picklist':
			return resolvePicklistDefault(picklistMeta)
		case 'array':
			return []
		case 'object':
		case 'record':
		case 'union':
		case 'json':
			return {}
		default:
			return ''
	}
}

function inferValueKind(value: unknown): ValueKind {
	if (typeof value === 'string') return 'string'
	if (typeof value === 'number') return 'number'
	if (typeof value === 'boolean') return 'boolean'
	if (Array.isArray(value)) return 'array'
	if (value && typeof value === 'object') return 'json'
	return null
}

export function RecordField(props: RendererProps): ReactElement {
	const resetVersion = useContext(FormResetVersion)
	return <RecordFieldEditor key={resetVersion} {...props} />
}

function RecordFieldEditor(props: RendererProps) {
	const { node, errors, inputProps, value, path } = props
	const info = node as RecordFieldNode
	const renderField = useFieldRenderer()
	const layout = info.layout ?? 'table'

	const rowIdRef = useRef(0)
	const recordValue = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
	const inherited = useContext(SecretFields)?.effectiveInput
	const inheritedRecord =
		info.value && fieldContains(info.value, (field) => field.kind === 'secret')
			? readPath(inherited, path)
			: undefined
	const keys = [
		...new Set([
			...Object.keys(recordValue),
			...Object.keys(isRecord(inheritedRecord) ? inheritedRecord : {}),
		]),
	]
	// Rows own identity/order only; field values always come from the form store.
	const [rowState, setRows] = useState<RecordRow[]>(() =>
		keys.map((key) => ({ id: `row_${rowIdRef.current++}`, key })),
	)
	const presentKeys = new Set(keys)
	const retainedRows = rowState.filter((row) => presentKeys.has(row.key))
	const retainedKeys = new Set(retainedRows.map((row) => row.key))
	const rows = [
		...retainedRows,
		...keys
			.filter((key) => !retainedKeys.has(key))
			.map((key) => ({
				id: `row_${rowIdRef.current++}`,
				key,
			})),
	]
	if (rows.length !== rowState.length || rows.some((row, index) => row !== rowState[index])) {
		setRows(rows)
	}
	const inferredValueKind = Object.values(recordValue).map(inferValueKind).find(Boolean) ?? null

	const minItems = info.min ?? 0
	const maxItems = info.max
	const isLocked = Boolean(inputProps.disabled || inputProps.readOnly)
	const canAdd =
		info.addable !== false && !isLocked && (maxItems === undefined || rows.length < maxItems)
	const canRemove = info.removable !== false
	const canReorder = info.reorderable !== false && rows.length > 1
	const editableKey = info.editableKey !== false

	const texts = useFormTexts()
	const keyLabel = info.key?.label ?? texts.record.keyLabel
	const valueLabel = info.valueMeta?.label ?? texts.record.valueLabel
	const keyPlaceholder = info.key?.placeholder
	const valuePlaceholder = info.valueMeta?.placeholder
	const valueNode = info.value ?? null
	const valueKind = valueNode?.kind ?? inferredValueKind
	const valuePicklistMeta = valueNode?.kind === 'picklist' ? (valueNode as PicklistFieldNode) : null
	const inlineAddEnabled =
		layout === 'table' &&
		canAdd &&
		!isLocked &&
		editableKey &&
		(valueKind === 'string' ||
			valueKind === 'number' ||
			valueKind === 'boolean' ||
			valueKind === 'picklist')
	const addLabel =
		info.addLabel ??
		(node.meta.label ? texts.record.addNamedRecord(node.meta.label) : texts.record.addRecord)

	const [draftKey, setDraftKey] = useState('')
	const [draftValue, setDraftValue] = useState<unknown>()
	const draftKeyRef = useRef<HTMLInputElement | null>(null)

	useEffect(() => {
		setDraftValue(undefined)
		setDraftKey('')
	}, [valueKind])

	useEffect(() => {
		if (!inlineAddEnabled) return undefined
		const handle = requestAnimationFrame(() => {
			draftKeyRef.current?.focus({ preventScroll: true })
		})
		return () => cancelAnimationFrame(handle)
	}, [inlineAddEnabled, rows.length])

	const baseErrors = normalizeErrorMessages(errors)
	const [jsonErrors, setJsonErrors] = useState<Record<string, boolean | undefined>>({})

	const commitRows = (nextRows: RecordRow[], nextValues: Record<string, unknown>) => {
		setRows(nextRows)
		triggerFormEvents(inputProps, nextValues, { blur: true })
	}

	const handleBlur = () => triggerFormBlur(inputProps)

	const existingKeySet = new Set(rows.map((row) => row.key))
	const draftKeyTrimmed = draftKey.trim()
	const draftKeyError =
		draftKeyTrimmed.length === 0
			? null
			: existingKeySet.has(draftKeyTrimmed)
				? texts.record.duplicateKey
				: null
	const draftKeyValid = draftKeyTrimmed.length > 0 && !draftKeyError

	const resolveDraftValue = () => {
		if (draftValue !== undefined) return draftValue
		if (valueNode) return resolveDefaultValueForNode(valueNode)
		return resolveDefaultValueForKind(valueKind, valuePicklistMeta)
	}

	const handleInlineAdd = () => {
		if (!draftKeyValid || !canAdd || isLocked) return
		commitRows([...rows, { id: `row_${rowIdRef.current++}`, key: draftKeyTrimmed }], {
			...recordValue,
			[draftKeyTrimmed]: resolveDraftValue(),
		})
		setDraftKey('')
		setDraftValue(undefined)
	}

	const handleKeyChange = (index: number, nextKey: string) => {
		const current = rows[index]
		if (!current || isLocked || !Object.hasOwn(recordValue, current.key) || nextKey === current.key)
			return
		if (existingKeySet.has(nextKey)) return
		const next = rows.map((row, idx) => (idx === index ? { ...row, key: nextKey } : row))
		commitRows(
			next,
			Object.fromEntries(
				Object.entries(recordValue).map(([key, entry]) => [
					key === current.key ? nextKey : key,
					entry,
				]),
			),
		)
	}

	const handleRemove = (index: number) => {
		if (!canRemove || isLocked || !Object.hasOwn(recordValue, rows[index]?.key ?? '')) return
		if (rows.length <= minItems) return
		const nextValues = { ...recordValue }
		delete nextValues[rows[index]!.key]
		commitRows(
			rows.filter((_, idx) => idx !== index),
			nextValues,
		)
	}

	const handleMove = (index: number, direction: number) => {
		if (!canReorder || isLocked) return
		const target = index + direction
		if (target < 0 || target >= rows.length) return
		const next = [...rows]
		const [removed] = next.splice(index, 1)
		next.splice(target, 0, removed)
		// Record keys have no persisted order. Moving a row only changes this editor.
		setRows(next)
	}

	const handleAdd = () => {
		if (!canAdd || isLocked) return
		const baseKey = (keyPlaceholder ?? info.key?.label ?? 'key').replaceAll(/\s+/g, '_')
		let index = rows.length + 1
		let nextKey = `${baseKey}_${index}`
		while (existingKeySet.has(nextKey)) {
			index += 1
			nextKey = `${baseKey}_${index}`
		}
		const nextValue = resolveDraftValue()
		const next: RecordRow[] = [...rows, { id: `row_${rowIdRef.current++}`, key: nextKey }]
		commitRows(next, { ...recordValue, [nextKey]: nextValue })
	}

	// Every row of a planned value type shares the same presentation node.
	// Keep that identity stable so editing one value does not rerender all siblings.
	const nestedValueNodes = useMemo(() => {
		const nodes = new Map<string, FieldNode>()
		for (const kind of valueNode ? [valueNode.kind] : ['string', 'number', 'boolean']) {
			const inferredNode =
				valueNode ??
				({
					kind,
					path: '',
					depth: node.depth + 1,
					required: false,
					nullable: false,
					meta: { label: valueLabel },
					...(kind === 'string' ? { control: 'text' as const } : {}),
					...(kind === 'boolean' ? { control: 'switch' as const } : {}),
				} as FieldNode)
			nodes.set(
				kind,
				tweakNestedNode({
					...inferredNode,
					...(valuePlaceholder ? { placeholder: valuePlaceholder } : {}),
				}),
			)
		}
		return nodes
	}, [valueNode, node.depth, valueLabel, valuePlaceholder])

	const renderValueControl = (current: unknown, row: RecordRow) => {
		const inferredType = valueNode?.kind ?? inferValueKind(current) ?? 'string'
		const childPath = [...path, row.key]
		const nestedNode = nestedValueNodes.get(inferredType)
		if (nestedNode) {
			return renderField({
				node: nestedNode,
				path: childPath,
				disabled: inputProps.disabled,
				readOnly: inputProps.readOnly,
			})
		}
		// A record without a value plan retains a JSON draft until parsing succeeds.
		return renderField({
			node: {
				kind: 'unsupported',
				path: '',
				depth: node.depth + 1,
				required: false,
				nullable: false,
				meta: { label: valueLabel },
				reason: 'JSON',
				readOnly: true,
			},
			path: childPath,
			disabled: inputProps.disabled,
			readOnly: inputProps.readOnly,
			children: (bound: RendererProps) => {
				const formatted = JSON.stringify(
					bound.value ?? (inferredType === 'array' ? [] : {}),
					null,
					2,
				)
				return (
					<Textarea
						key={row.id}
						id={bound.inputProps.id}
						name={bound.inputProps.name}
						defaultValue={formatted}
						minRows={4}
						autosize
						error={joinErrorMessages([
							...(bound.errors ?? []),
							...(jsonErrors[row.id] ? [texts.validation.jsonError] : []),
						])}
						onBlur={(event) => {
							if (isLocked) return
							try {
								triggerFormEvents(
									bound.inputProps,
									JSON.parse(event.currentTarget.value || formatted),
									{ blur: true },
								)
								setJsonErrors((prev) => ({ ...prev, [row.id]: undefined }))
							} catch {
								setJsonErrors((prev) => ({ ...prev, [row.id]: true }))
							}
						}}
						disabled={inputProps.disabled ?? false}
						readOnly={inputProps.readOnly ?? false}
						styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
					/>
				)
			},
		})
	}

	const renderActions = (idx: number) => (
		<Group gap="xs">
			{canReorder ? (
				<>
					<ActionIcon
						variant="subtle"
						onClick={() => handleMove(idx, -1)}
						disabled={idx === 0 || isLocked}
						aria-label={texts.actions.moveUp}
						title={texts.actions.moveUpLocalTitle}
						type="button"
					>
						<IconArrowUp size={16} />
					</ActionIcon>
					<ActionIcon
						variant="subtle"
						onClick={() => handleMove(idx, 1)}
						disabled={idx === rows.length - 1 || isLocked}
						aria-label={texts.actions.moveDown}
						title={texts.actions.moveDownLocalTitle}
						type="button"
					>
						<IconArrowDown size={16} />
					</ActionIcon>
				</>
			) : null}
			{canRemove && Object.hasOwn(recordValue, rows[idx]!.key) ? (
				<ActionIcon
					variant="subtle"
					color="red"
					onClick={() => handleRemove(idx)}
					disabled={isLocked || rows.length <= minItems}
					aria-label={texts.actions.remove}
					type="button"
				>
					<IconTrash size={16} />
				</ActionIcon>
			) : null}
		</Group>
	)

	const keyWidth = info.key?.width
	const valueWidth = info.valueMeta?.width

	const tableRows = rows.map((row, idx) => (
		<tr key={row.id}>
			<td style={keyWidth ? { width: keyWidth } : undefined}>
				{editableKey ? (
					<TextInput
						value={row.key}
						onChange={(event) => handleKeyChange(idx, event.currentTarget.value)}
						onBlur={handleBlur}
						placeholder={keyPlaceholder}
						disabled={isLocked}
						readOnly={inputProps.readOnly ?? false}
					/>
				) : (
					<Text size="sm">{row.key}</Text>
				)}
			</td>
			<td style={valueWidth ? { width: valueWidth } : undefined}>
				{renderValueControl(recordValue[row.key], row)}
			</td>
			<td style={{ width: 120 }}>{renderActions(idx)}</td>
		</tr>
	))

	const inlineAddRow = inlineAddEnabled ? (
		<tr>
			<td style={keyWidth ? { width: keyWidth } : undefined}>
				<Stack gap={4}>
					<TextInput
						value={draftKey}
						onChange={(event) => setDraftKey(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === 'Enter') {
								event.preventDefault()
								handleInlineAdd()
							}
						}}
						onBlur={handleBlur}
						placeholder={keyPlaceholder ?? keyLabel}
						disabled={isLocked}
						readOnly={inputProps.readOnly ?? false}
						ref={draftKeyRef}
					/>
					{draftKeyError ? (
						<Text size="xs" c="red.6">
							{draftKeyError}
						</Text>
					) : null}
				</Stack>
			</td>
			<td style={valueWidth ? { width: valueWidth } : undefined}>
				<PendingScalar
					node={nestedValueNodes.get(valueKind ?? 'string')!}
					value={resolveDraftValue()}
					onChange={setDraftValue}
					onConfirm={handleInlineAdd}
				/>
			</td>
			<td style={{ width: 120 }}>
				<Group gap="xs" justify="flex-end">
					<ActionIcon
						variant="light"
						onClick={handleInlineAdd}
						disabled={!draftKeyValid || isLocked}
						aria-label={texts.actions.add}
						type="button"
					>
						<IconPlus size={16} />
					</ActionIcon>
				</Group>
			</td>
		</tr>
	) : null

	const listRows = rows.map((row, idx) => (
		<Card key={row.id} withBorder shadow="xs" p="md">
			<Group justify="space-between" align="center" mb="sm">
				<Group gap="xs">
					<Text fw={600}>{row.key || `#${idx + 1}`}</Text>
					{editableKey ? (
						<TextInput
							value={row.key}
							onChange={(event) => handleKeyChange(idx, event.currentTarget.value)}
							onBlur={handleBlur}
							placeholder={keyPlaceholder}
							disabled={isLocked}
							readOnly={inputProps.readOnly ?? false}
						/>
					) : null}
				</Group>
				{renderActions(idx)}
			</Group>
			<Stack gap={6}>{renderValueControl(recordValue[row.key], row)}</Stack>
		</Card>
	))

	const content =
		layout === 'table' && (rows.length > 0 || inlineAddEnabled) ? (
			<Table withTableBorder verticalSpacing="xs" horizontalSpacing="sm" highlightOnHover>
				<thead>
					<tr>
						<th style={keyWidth ? { width: keyWidth } : undefined}>{keyLabel}</th>
						<th style={valueWidth ? { width: valueWidth } : undefined}>{valueLabel}</th>
						<th>{texts.actions.actionsHeader}</th>
					</tr>
				</thead>
				<tbody>
					{tableRows}
					{inlineAddRow}
					{rows.length === 0 ? (
						<tr>
							<td colSpan={3}>
								<Text size="sm" c="dimmed" py={6}>
									{info.emptyHint ?? texts.record.emptyHint}
								</Text>
							</td>
						</tr>
					) : null}
				</tbody>
			</Table>
		) : rows.length === 0 ? (
			<Card withBorder shadow="xs" p="md">
				<Text size="sm" c="dimmed">
					{info.emptyHint ?? texts.record.emptyHint}
				</Text>
			</Card>
		) : (
			<Stack gap="md">{listRows}</Stack>
		)

	return (
		<FieldChrome
			errorId={inputProps.errorId}
			{...cleanProps({
				label: node.meta.label,
				required: node.required,
				description: node.meta.description,
				help: node.meta.help,
				hint: node.meta.hint,
				badge: node.meta.badge,
				errors: baseErrors,
				hideLabel: node.meta.hideLabel,
				hideRequired: node.meta.hideRequired,
			})}
		>
			<Stack gap="md">
				{content}
				{canAdd && !inlineAddEnabled ? (
					<Button
						leftSection={<IconPlus size={16} />}
						variant="light"
						onClick={handleAdd}
						disabled={isLocked}
						type="button"
					>
						{addLabel}
					</Button>
				) : null}
			</Stack>
		</FieldChrome>
	)
}
