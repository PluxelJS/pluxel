import {
	ActionIcon,
	Button,
	Card,
	Group,
	Table,
	SimpleGrid,
	Stack,
	Text,
	Textarea,
} from '@mantine/core'
import {
	IconArrowDown,
	IconArrowUp,
	IconGripVertical,
	IconPlus,
	IconTrash,
} from '@tabler/icons-react'
import {
	DndContext,
	PointerSensor,
	type UniqueIdentifier,
	useSensor,
	useSensors,
	DragOverlay,
	closestCenter,
} from '@dnd-kit/core'
import { SortableContext, arrayMove, rectSortingStrategy, useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactElement,
	type ReactNode,
} from 'react'
import { FormResetVersion } from '../internal/formContext'
import { GRID_COLUMN_THRESHOLD } from '../../../core/constants'
import { useFormTexts } from '../internal/formTexts'
import type {
	ArrayFieldNode,
	FieldNode,
	PicklistFieldNode,
	StringFieldNode,
} from '../../../core/fields'
import { FieldChrome } from '../chrome/FieldChrome'
import { useFieldRenderer } from '../internal/fieldRendererContext'
import { cleanProps } from '../../utils/propHelpers'
import { PicklistControl } from './controls/PicklistControl'
import { PendingScalar } from './controls/PendingScalar'
import {
	joinErrorMessages,
	normalizeErrorMessages,
	type FormFieldError,
	type RendererProps,
	type TriggerOptions,
	triggerFormBlur,
	triggerFormEvents,
} from './types'
import { tweakNestedNode } from './nested'

const EMPTY_ARRAY_ITEMS: unknown[] = []

function cloneValue<T>(value: T): T {
	if (value == null || typeof value !== 'object') return value
	try {
		return structuredClone(value)
	} catch {
		return JSON.parse(JSON.stringify(value)) as T
	}
}

function defaultItemForNode(node?: FieldNode | null): unknown {
	if (!node) return ''
	switch (node.kind) {
		case 'string':
			return ''
		case 'number':
			return 0
		case 'boolean':
			return false
		case 'picklist': {
			const meta = node as PicklistFieldNode
			if (meta.entries?.length) return meta.entries[0].value
			if (meta.options?.length) return meta.options[0]
			return ''
		}
		case 'array':
			return []
		case 'record':
		case 'object':
		case 'union':
			return {}
		default:
			return ''
	}
}

interface ArrayItemLayoutInfo {
	compact: boolean
	maxColumns: 1 | 2 | 3
}

function analyzeArrayItemLayout(node?: FieldNode | null): ArrayItemLayoutInfo {
	if (!node) return { compact: false, maxColumns: 1 }
	switch (node.kind) {
		case 'boolean':
			return { compact: true, maxColumns: 3 }
		case 'number':
		case 'picklist':
			return { compact: true, maxColumns: 3 }
		case 'string': {
			const control = (node as any).control
			if (control === 'textarea' || control === 'code') return { compact: false, maxColumns: 1 }
			return { compact: true, maxColumns: 2 }
		}
		default:
			return { compact: false, maxColumns: 1 }
	}
}

function resolveArrayColumns(
	layoutInfo: ArrayItemLayoutInfo,
	itemCount: number,
	explicitColumns?: number,
	disableAutoGrid?: boolean,
): number {
	if (explicitColumns && explicitColumns > 0) {
		return Math.min(explicitColumns, layoutInfo.maxColumns)
	}
	if (disableAutoGrid) return 1
	if (!layoutInfo.compact) return 1
	if (itemCount < GRID_COLUMN_THRESHOLD) return 1
	if (itemCount >= 6 && layoutInfo.maxColumns >= 3) return 3
	if (itemCount >= 4 && layoutInfo.maxColumns >= 2) return 2
	if (itemCount >= 3 && layoutInfo.maxColumns >= 2) return 2
	return 1
}

export function reorderList<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
	if (
		fromIndex === toIndex ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= list.length ||
		toIndex >= list.length
	) {
		return [...list]
	}
	// `arrayMove` expects a mutable array; keep `list` readonly-friendly.
	return arrayMove([...list], fromIndex, toIndex)
}

type SortableCardProps = {
	id: UniqueIdentifier
	children: ReactNode
	disabled?: boolean
}

function SortableCard(props: SortableCardProps) {
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
		id: props.id,
		disabled: props.disabled,
	})
	const style = {
		transform: CSS.Transform.toString(transform),
		transition,
		opacity: isDragging ? 0.75 : undefined,
	}

	return (
		<div ref={setNodeRef} style={style} {...attributes} {...listeners}>
			{props.children}
		</div>
	)
}

function createArrayItemKey(nextId: number) {
	return `array-item-${nextId}`
}

type ArrayFieldPicklistProps = {
	node: ArrayFieldNode
	inputProps: RendererProps['inputProps']
	items: unknown[]
	itemNode: PicklistFieldNode
	baseErrors: FormFieldError[]
	updateItems: (next: unknown[], options?: TriggerOptions) => void
	handleBlur: () => void
	isLocked: boolean
}

function ArrayFieldPicklist(props: ArrayFieldPicklistProps) {
	const { node, inputProps, items, itemNode, baseErrors, updateItems, handleBlur, isLocked } = props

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
				hideLabel: node.meta.hideLabel,
				hideRequired: node.meta.hideRequired,
			})}
		>
			<PicklistControl
				error={joinErrorMessages(normalizeErrorMessages(baseErrors)) ?? undefined}
				id={inputProps.id}
				name={inputProps.name}
				aria-invalid={inputProps['aria-invalid']}
				aria-describedby={inputProps['aria-describedby']}
				ariaLabel={node.meta.label}
				node={itemNode}
				multiple
				maxValues={node.max}
				value={items}
				onChange={(next) => {
					if (Array.isArray(next)) updateItems(next)
					else if (next == null) updateItems([])
					else updateItems([next])
				}}
				onBlur={handleBlur}
				disabled={isLocked}
				required={false}
			/>
		</FieldChrome>
	)
}

export function ArrayField(props: RendererProps): ReactElement {
	const resetVersion = useContext(FormResetVersion)
	const { node, errors, inputProps, value } = props
	const info = node as ArrayFieldNode
	const items = Array.isArray(value) ? (value as unknown[]) : []
	const itemNode = info.item ?? null

	const isLocked = Boolean(inputProps.disabled || inputProps.readOnly)

	if (info.layout === 'picker' && itemNode?.kind === 'picklist') {
		const baseErrors = normalizeErrorMessages(errors)

		const updateItems = (next: unknown[], options?: TriggerOptions) =>
			triggerFormEvents(inputProps, next, options)
		const handleBlur = () => triggerFormBlur(inputProps)

		return (
			<ArrayFieldPicklist
				inputProps={inputProps}
				node={info}
				items={items}
				itemNode={itemNode as PicklistFieldNode}
				baseErrors={baseErrors}
				updateItems={updateItems}
				handleBlur={handleBlur}
				isLocked={isLocked}
			/>
		)
	}

	if (!props.arrayActions) throw new Error('Array field requires array actions')
	return <ArrayFieldMain key={resetVersion} {...props} arrayActions={props.arrayActions} />
}

function ArrayFieldMain(
	props: RendererProps & { arrayActions: NonNullable<RendererProps['arrayActions']> },
) {
	const { node, errors, inputProps, value } = props
	const info = node as ArrayFieldNode
	const renderField = useFieldRenderer()
	const texts = useFormTexts()
	const items = Array.isArray(value) ? (value as unknown[]) : EMPTY_ARRAY_ITEMS
	const itemNode = info.item ?? null

	const layoutInfo = analyzeArrayItemLayout(itemNode)
	const columns = resolveArrayColumns(layoutInfo, items.length, info.columns, info.disableAutoGrid)
	const preferredLayout = info.layout ?? (columns > 1 ? 'grid' : 'list')
	const layout =
		preferredLayout === 'picker' && itemNode?.kind !== 'picklist'
			? columns > 1
				? 'grid'
				: 'list'
			: preferredLayout
	const isLocked = Boolean(inputProps.disabled || inputProps.readOnly)

	const minItems = info.min ?? 0
	const maxItems = info.max
	const canAdd =
		info.addable !== false && !isLocked && (maxItems === undefined || items.length < maxItems)
	const canRemove = info.removable !== false
	const canReorder = info.reorderable !== false && items.length > 1
	const itemLabel = info.itemLabel ?? node.meta.label ?? texts.array.itemLabel
	const addLabel =
		info.addLabel ?? (itemLabel ? texts.array.addNamedItem(itemLabel) : texts.array.addItem)

	const baseErrors = normalizeErrorMessages(errors)

	const [jsonParseErrors, setJsonParseErrors] = useState<Record<string, boolean | undefined>>({})
	const itemKeyIdRef = useRef(0)
	const itemKeysRef = useRef<string[]>([])

	useEffect(() => {
		setJsonParseErrors({})
	}, [items.length])

	if (itemKeysRef.current.length < items.length) {
		for (let i = itemKeysRef.current.length; i < items.length; i++) {
			itemKeysRef.current.push(createArrayItemKey(itemKeyIdRef.current++))
		}
	} else if (itemKeysRef.current.length > items.length) {
		itemKeysRef.current = itemKeysRef.current.slice(0, items.length)
	}

	const itemKeys = itemKeysRef.current
	const handleBlur = () => triggerFormBlur(inputProps)
	const handleAdd = () => {
		if (!canAdd) return
		itemKeysRef.current = [...itemKeys, createArrayItemKey(itemKeyIdRef.current++)]
		props.arrayActions.push(cloneValue(itemTemplate))
		handleBlur()
	}
	const handleRemove = (index: number) => {
		if (!canRemove || isLocked || items.length <= minItems) return
		itemKeysRef.current = itemKeys.filter((_, i) => i !== index)
		props.arrayActions.remove(index)
		handleBlur()
	}
	const moveItem = (from: number, to: number) => {
		if (
			!canReorder ||
			isLocked ||
			from === to ||
			from < 0 ||
			to < 0 ||
			from >= items.length ||
			to >= items.length
		)
			return
		itemKeysRef.current = reorderList(itemKeys, from, to)
		props.arrayActions.move(from, to)
		handleBlur()
	}
	const handleMove = (index: number, direction: number) => moveItem(index, index + direction)

	type ControlRenderResult = { node: ReactNode; inline?: boolean }
	type ControlRenderOptions = { compact?: boolean }

	const inferredPrimitiveKind = useMemo(() => {
		for (const item of items) {
			if (typeof item === 'string') return 'string'
			if (typeof item === 'number') return 'number'
			if (typeof item === 'boolean') return 'boolean'
			if (item == null) continue
			break
		}
		return null
	}, [items])

	const compactKind = itemNode?.kind ?? inferredPrimitiveKind
	const stringMeta = itemNode?.kind === 'string' ? (itemNode as StringFieldNode) : null
	const isLongText = stringMeta?.control === 'textarea' || stringMeta?.control === 'code'
	const isCompactList =
		layout === 'list' &&
		(compactKind === 'string' ||
			compactKind === 'number' ||
			compactKind === 'boolean' ||
			compactKind === 'picklist') &&
		!(compactKind === 'string' && isLongText)
	const inlineAddEnabled = isCompactList && canAdd && !isLocked
	const [draftValue, setDraftValue] = useState<unknown>()
	const itemTemplate =
		info.defaultItem === undefined ? defaultItemForNode(itemNode) : info.defaultItem

	useEffect(() => {
		setDraftValue(undefined)
	}, [compactKind])

	const nestedItemNode = useMemo(() => (itemNode ? tweakNestedNode(itemNode) : null), [itemNode])
	const fallbackScalar = (kind: 'boolean' | 'number' | 'string', index: number): FieldNode => {
		const base = {
			path: node.path,
			depth: node.depth + 1,
			required: false,
			nullable: false,
			meta: {
				label: `${itemLabel} #${index + 1}`,
				hideLabel: true,
				hideRequired: true,
			},
		}
		if (kind === 'number') return { ...base, kind }
		if (kind === 'boolean') return { ...base, kind, control: 'switch' }
		return { ...base, kind, control: 'text' }
	}
	const renderControl = (
		index: number,
		current: unknown,
		options: ControlRenderOptions = {},
	): ControlRenderResult => {
		const inferred =
			typeof current === 'number' ? 'number' : typeof current === 'boolean' ? 'boolean' : 'string'
		const childNode = nestedItemNode ?? fallbackScalar(inferred, index)
		const json = !itemNode && current !== null && typeof current === 'object'
		return {
			inline: childNode.kind === 'boolean' && !options.compact,
			node: renderField({
				node: childNode,
				path: [...props.path, index],
				disabled: inputProps.disabled,
				readOnly: inputProps.readOnly,
				...(json
					? {
							children: (bound: RendererProps) => {
								const itemKey = itemKeys[index]!
								const formatted = JSON.stringify(bound.value, null, 2)
								return (
									<Textarea
										key={itemKey}
										id={bound.inputProps.id}
										name={bound.inputProps.name}
										aria-label={`${itemLabel} #${index + 1}`}
										defaultValue={formatted}
										minRows={4}
										autosize
										error={joinErrorMessages([
											...(bound.errors ?? []),
											...(jsonParseErrors[itemKey] ? [texts.validation.jsonError] : []),
										])}
										onBlur={(event) => {
											if (isLocked) return
											try {
												triggerFormEvents(
													bound.inputProps,
													JSON.parse(event.currentTarget.value || formatted),
													{ blur: true },
												)
												setJsonParseErrors((prev) => ({ ...prev, [itemKey]: undefined }))
											} catch {
												setJsonParseErrors((prev) => ({
													...prev,
													[itemKey]: true,
												}))
											}
										}}
										disabled={inputProps.disabled}
										readOnly={inputProps.readOnly}
										styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)' } }}
									/>
								)
							},
						}
					: {}),
			}),
		}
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
						type="button"
					>
						<IconArrowUp size={16} />
					</ActionIcon>
					<ActionIcon
						variant="subtle"
						onClick={() => handleMove(idx, 1)}
						disabled={idx === items.length - 1 || isLocked}
						aria-label={texts.actions.moveDown}
						type="button"
					>
						<IconArrowDown size={16} />
					</ActionIcon>
				</>
			) : null}
			{canRemove ? (
				<ActionIcon
					variant="subtle"
					color="red"
					onClick={() => handleRemove(idx)}
					disabled={isLocked || items.length <= minItems}
					aria-label={texts.actions.remove}
					type="button"
				>
					<IconTrash size={16} />
				</ActionIcon>
			) : null}
		</Group>
	)

	const handleInlineAdd = () => {
		const valueToAdd = draftValue === undefined ? itemTemplate : draftValue
		if (!canAdd) return
		itemKeysRef.current = [...itemKeys, createArrayItemKey(itemKeyIdRef.current++)]
		props.arrayActions.push(cloneValue(valueToAdd))
		handleBlur()
		setDraftValue(undefined)
	}

	const inlineAddRow = inlineAddEnabled ? (
		<tr>
			<td style={{ width: 56 }}>
				<Text size="xs" c="dimmed">
					{texts.array.newRow}
				</Text>
			</td>
			<td>
				<PendingScalar
					node={nestedItemNode ?? fallbackScalar(inferredPrimitiveKind ?? 'string', items.length)}
					value={draftValue === undefined ? itemTemplate : draftValue}
					onChange={setDraftValue}
					onConfirm={handleInlineAdd}
					focusKey={items.length}
				/>
			</td>
			<td style={{ width: 120 }}>
				<Group gap="xs" justify="flex-end">
					<ActionIcon
						variant="light"
						onClick={handleInlineAdd}
						disabled={isLocked}
						aria-label={texts.actions.add}
						type="button"
					>
						<IconPlus size={16} />
					</ActionIcon>
				</Group>
			</td>
		</tr>
	) : null

	const renderItemCard = (item: unknown, idx: number, itemKey: string) => {
		const control = renderControl(idx, item)
		const inline = layout === 'grid' ? false : control.inline
		const actionsNode = (
			<Group gap="xs" align="center">
				{canReorder && !isCompactList ? (
					<IconGripVertical size={16} style={{ cursor: 'grab', opacity: 0.75 }} />
				) : null}
				{renderActions(idx)}
			</Group>
		)

		if (inline) {
			return {
				inline: true,
				element: (
					<Card key={itemKey} withBorder shadow="xs" p="md" style={{ flex: '0 1 280px' }}>
						<Group justify="space-between" align="center">
							{control.node}
							{actionsNode}
						</Group>
					</Card>
				),
			}
		}

		return {
			inline: false,
			element: (
				<Card key={itemKey} withBorder shadow="xs" p="md">
					<Group justify="space-between" mb="sm">
						<Text fw={600}>
							{itemLabel} #{idx + 1}
						</Text>
						{actionsNode}
					</Group>
					<Stack gap={6}>{control.node}</Stack>
				</Card>
			),
		}
	}

	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
	const reorderEnabled = canReorder && !isLocked
	const dragEnabled = reorderEnabled && !isCompactList
	const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null)

	const renderedCards = items.map((item, idx) => ({
		...renderItemCard(item, idx, itemKeys[idx] ?? createArrayItemKey(itemKeyIdRef.current++)),
		id: itemKeys[idx] ?? createArrayItemKey(itemKeyIdRef.current++),
	}))
	const inlineCards = renderedCards.filter((item) => item.inline)
	const blockCards = renderedCards.filter((item) => !item.inline)

	const tableRows = items.map((item, idx) => {
		const control = renderControl(idx, item, { compact: true })
		return (
			<tr key={itemKeys[idx] ?? `row-${idx}`}>
				<td style={{ width: 56 }}>
					<Text size="sm" c="dimmed">
						#{idx + 1}
					</Text>
				</td>
				<td>
					<Stack gap={4}>{control.node}</Stack>
				</td>
				<td style={{ width: 120 }}>{renderActions(idx)}</td>
			</tr>
		)
	})

	const dragOverlay =
		activeId !== null ? (
			<DragOverlay>
				<Card shadow="lg" padding="md" radius="sm">
					<Text size="sm" c="dimmed">
						{texts.array.dragToReorder}
					</Text>
				</Card>
			</DragOverlay>
		) : null

	const wrapSortable = (content: ReactNode) =>
		dragEnabled ? (
			<DndContext
				sensors={sensors}
				collisionDetection={closestCenter}
				onDragStart={(event) => setActiveId(event.active.id)}
				onDragEnd={(event) => {
					setActiveId(null)
					const { active, over } = event
					if (!over || active.id === over.id) return
					const from = renderedCards.findIndex((item) => item.id === active.id)
					const to = renderedCards.findIndex((item) => item.id === over.id)
					moveItem(from, to)
				}}
				onDragCancel={() => setActiveId(null)}
			>
				<SortableContext
					items={renderedCards.map((item) => item.id)}
					strategy={rectSortingStrategy}
				>
					{content}
				</SortableContext>
				{dragOverlay}
			</DndContext>
		) : (
			content
		)

	const sortableBlockCards =
		reorderEnabled && blockCards.length > 0
			? blockCards.map((item) => (
					<SortableCard key={item.id} id={item.id} disabled={!reorderEnabled}>
						{item.element}
					</SortableCard>
				))
			: blockCards.map((item) => item.element)

	const sortableInlineCards =
		reorderEnabled && inlineCards.length > 0
			? inlineCards.map((item) => (
					<SortableCard key={item.id} id={item.id} disabled={!reorderEnabled}>
						{item.element}
					</SortableCard>
				))
			: inlineCards.map((item) => item.element)

	const itemsNode =
		isCompactList && (items.length > 0 || inlineAddEnabled) ? (
			<Table withTableBorder verticalSpacing="xs" horizontalSpacing="sm" highlightOnHover>
				<Table.Thead>
					<Table.Tr>
						<Table.Th w={56}>#</Table.Th>
						<Table.Th>{itemLabel}</Table.Th>
						<Table.Th w={120} ta="end">
							{texts.actions.actionsHeader}
						</Table.Th>
					</Table.Tr>
				</Table.Thead>
				{/* The inline add row is the empty-state affordance; no separate hint row. */}
				<tbody>
					{tableRows}
					{inlineAddRow}
				</tbody>
			</Table>
		) : items.length === 0 ? (
			<Card withBorder shadow="xs" p="md">
				<Text size="sm" c="dimmed">
					{info.emptyHint ?? texts.array.emptyHint}
				</Text>
			</Card>
		) : layout === 'grid' ? (
			wrapSortable(
				<SimpleGrid cols={columns} spacing="md">
					{sortableBlockCards}
				</SimpleGrid>,
			)
		) : (
			wrapSortable(
				<>
					{sortableInlineCards.length > 0 ? (
						<Group gap="md" wrap="wrap">
							{sortableInlineCards}
						</Group>
					) : null}
					{sortableBlockCards.length > 0 ? <Stack gap="md">{sortableBlockCards}</Stack> : null}
				</>,
			)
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
				{itemsNode}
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
