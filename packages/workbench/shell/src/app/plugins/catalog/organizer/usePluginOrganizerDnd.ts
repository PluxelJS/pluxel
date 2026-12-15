import {
	type DragEndEvent,
	type DragStartEvent,
	KeyboardSensor,
	type UniqueIdentifier,
	PointerSensor,
	useSensor,
	useSensors,
} from '@dnd-kit/core'
import { arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { startTransition, useCallback, useEffect, useMemo, useState } from 'react'
import { sortPluginIdsByOrder } from './groupOperations'
import { assertNoDup } from './organizerModel'
import {
	buildContainers,
	fromCid,
	fromGid,
	fromIid,
	gid,
	isCid,
	isGid,
	isIid,
} from './controllerModel'
import type { GroupConfig } from './types'

type UsePluginOrganizerDndArgs = {
	groups: GroupConfig[]
	expandFamilies: (ids: string[]) => string[]
	ungroupedOrder: string[]
	selectedIds: string[]
	selectedSet: Set<string>
	selectOnly: (pluginId: string) => void
	moveRows: (groups: GroupConfig[], ungrouped: string[]) => void
}

const insertKeepOrder = (
	base: string[],
	moving: Set<string>,
	orderedMoving: string[],
	at: number,
) => {
	const filtered = base.filter((id) => !moving.has(id))
	const nextIndex = Math.max(0, Math.min(at, filtered.length))
	return [...filtered.slice(0, nextIndex), ...orderedMoving, ...filtered.slice(nextIndex)]
}

const computeTargetIndex = (
	full: string[],
	movingSet: Set<string>,
	overId?: string,
	opts?: { selfBehavior?: 'before' | 'after' },
): number => {
	const filtered = full.filter((id) => !movingSet.has(id))
	if (!overId) return filtered.length

	if (movingSet.has(overId)) {
		const behavior = opts?.selfBehavior ?? 'after'
		let first = Number.POSITIVE_INFINITY
		let last = -1
		for (let index = 0; index < full.length; index += 1) {
			if (!movingSet.has(full[index])) continue
			first = Math.min(first, index)
			last = Math.max(last, index)
		}

		if (behavior === 'after') {
			const next = full.slice(last + 1).find((id) => !movingSet.has(id))
			return next ? Math.max(0, filtered.indexOf(next) + 1) : filtered.length
		}

		const prev = full
			.slice(0, Math.max(0, first))
			.toReversed()
			.find((id) => !movingSet.has(id))
		return prev ? Math.max(0, filtered.indexOf(prev)) : 0
	}

	return Math.max(0, filtered.indexOf(overId))
}

export function usePluginOrganizerDnd({
	groups,
	expandFamilies,
	ungroupedOrder,
	selectedIds,
	selectedSet,
	selectOnly,
	moveRows,
}: UsePluginOrganizerDndArgs) {
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	)

	const [dragActiveId, setDragActiveId] = useState<UniqueIdentifier | null>(null)
	const groupIdsSortable = useMemo(() => groups.map((group) => gid(group.groupId)), [groups])

	useEffect(() => {
		if (dragActiveId === null) return
		const previous = document.body.style.userSelect
		document.body.style.userSelect = 'none'
		return () => {
			document.body.style.userSelect = previous
		}
	}, [dragActiveId])

	const handleDragStart = useCallback(
		({ active }: DragStartEvent) => {
			setDragActiveId(active.id)
			if (isIid(active.id)) {
				const pluginId = fromIid(String(active.id))
				if (!selectedSet.has(pluginId)) {
					startTransition(() => selectOnly(pluginId))
				}
			}
		},
		[selectedSet, selectOnly],
	)

	const handleDragEnd = useCallback(
		({ active, over, delta }: DragEndEvent) => {
			setDragActiveId(null)

			const activeId = active?.id as UniqueIdentifier
			const overId = over?.id as UniqueIdentifier | undefined
			if (!overId) return

			const containers = buildContainers(groups, ungroupedOrder)

			if (isGid(activeId) && isGid(overId)) {
				const movingGroupId = fromGid(String(activeId))
				const targetGroupId = fromGid(String(overId))
				const groupOrder = groups.map((group) => group.groupId)
				const oldIndex = groupOrder.indexOf(movingGroupId)
				const newIndex = groupOrder.indexOf(targetGroupId)
				if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) return
				moveRows(arrayMove(groups, oldIndex, newIndex), ungroupedOrder)
				return
			}

			if (!isIid(activeId)) return

			const draggingPluginId = fromIid(String(activeId))
			const movingIds = sortPluginIdsByOrder(
				expandFamilies(selectedIds.includes(draggingPluginId) ? selectedIds : [draggingPluginId]),
				groups,
				ungroupedOrder,
			)
			const movingSet = new Set(movingIds)
			const originContainer = containers.itemToContainer.get(draggingPluginId)
			if (!originContainer) return

			const targetContainer = isCid(overId)
				? fromCid(String(overId))
				: isIid(overId)
					? (containers.itemToContainer.get(fromIid(String(overId))) ?? 'ROOT_UNGROUPED')
					: undefined
			if (!targetContainer) return

			const targetItems = containers.containerToItems.get(targetContainer) ?? []
			const targetId = isIid(overId) ? fromIid(String(overId)) : undefined
			const targetIndex = computeTargetIndex(targetItems, movingSet, targetId, {
				selfBehavior: (delta?.y ?? 0) < 0 ? 'before' : 'after',
			})
			const nextGroups = groups.map((group) => ({
				...group,
				pluginIds:
					group.groupId === targetContainer
						? insertKeepOrder(group.pluginIds, movingSet, movingIds, targetIndex)
						: group.pluginIds.filter((id) => !movingSet.has(id)),
			}))
			const nextUngrouped =
				targetContainer === 'ROOT_UNGROUPED'
					? insertKeepOrder(ungroupedOrder, movingSet, movingIds, targetIndex)
					: ungroupedOrder.filter((id) => !movingSet.has(id))
			assertNoDup(nextGroups, nextUngrouped)
			moveRows(nextGroups, nextUngrouped)
		},
		[expandFamilies, groups, moveRows, selectedIds, ungroupedOrder],
	)

	return {
		dragActiveId,
		groupIdsSortable,
		handleDragCancel: () => setDragActiveId(null),
		handleDragEnd,
		handleDragStart,
		sensors,
	}
}
