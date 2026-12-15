import type { GroupConfig } from './types'

export const arraysEqual = (a: string[], b: string[]) => {
	if (a === b) return true
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false
	}
	return true
}

export const assertNoDup = (groups: GroupConfig[], ungrouped: string[]) => {
	if (process.env.NODE_ENV !== 'production') {
		const seen = new Map<string, number>()
		for (const id of ungrouped) seen.set(id, (seen.get(id) ?? 0) + 1)
		for (const g of groups) for (const id of g.pluginIds) seen.set(id, (seen.get(id) ?? 0) + 1)
		const dup = [...seen].filter(([, n]) => n > 1).map(([id]) => id)
		if (dup.length > 0) console.warn('[PluginOrganizer] Duplicate ids detected:', dup)
	}
}

export const COLLAPSE_STORAGE_KEY = 'pluxel:plugin-organizer:collapsed'

export const readCollapsedState = (): Record<string, boolean> => {
	if (typeof window === 'undefined') return {}
	try {
		const raw = window.localStorage.getItem(COLLAPSE_STORAGE_KEY)
		if (!raw) return {}
		const parsed = JSON.parse(raw)
		if (Array.isArray(parsed)) {
			return parsed.reduce<Record<string, boolean>>((acc, id) => {
				if (typeof id === 'string') acc[id] = true
				return acc
			}, {})
		}
	} catch (error) {
		console.warn('[PluginOrganizer] Failed to parse collapse state', error)
	}
	return {}
}
