import type {
	PluginStatusSnapshot,
	PluginCatalogSection,
	PluginCatalogSnapshot,
} from '@pluxel/services/management/client'
import { baseLocale, type Locale } from '#i18n'
import { describePluginStatus } from '../pluginOverviewModel'
import { formatPluginNodeRoute } from '@pluxel/core'
import {
	describePluginDefinition,
	describePluginExecution,
	describePluginRecentUpdate,
} from '../pluginExecutionPresentation'
import { arraysEqual } from './organizer/organizerModel'
import type { GroupConfig, PluginStatuses } from './organizer/types'

export type OverviewSnapshot = {
	statuses: PluginStatuses
	groups: GroupConfig[]
	total: number
	statusCounts: StatusCounts
	attentionCount: number
}

export type StatusCounts = {
	running: number
	stopped: number
	unavailable: number
}

export const EMPTY_OVERVIEW: OverviewSnapshot = {
	statuses: {},
	groups: [],
	total: 0,
	statusCounts: {
		running: 0,
		stopped: 0,
		unavailable: 0,
	},
	attentionCount: 0,
}

const toStatuses = (entries: readonly PluginStatusSnapshot[], locale: Locale = baseLocale) => {
	const snapshot: PluginStatuses = {}
	const updateKind = entries[0]?.execution.update.kind
	const showExecution =
		updateKind === 'unreported' ||
		entries.some((entry) => entry.execution.update.kind !== updateKind)
	const sep = locale === 'en' ? '; ' : '；'
	for (const entry of entries) {
		const { route: id } = entry
		const definition = describePluginDefinition(entry.address.definition, locale)
		const execution = describePluginExecution(entry.execution, locale)
		const recentUpdate = describePluginRecentUpdate(entry.recentUpdate, locale)
		snapshot[id] = {
			presentation: describePluginStatus(entry, locale),
			id,
			address: entry.address,
			reference: entry.reference,
			name: entry.label.text,
			definitionLabel: definition.compactLabel,
			packageName: definition.packageName ?? undefined,
			sourceSpace: definition.sourceSpace ?? undefined,
			sourcePath: definition.path ?? undefined,
			exportName: definition.exportName,
			executionBadge: showExecution
				? {
						label: execution.badgeLabel,
						tone: execution.badgeTone,
						description: `${execution.badgeLabel} · ${execution.currentLabel} · ${execution.artifactLabel}${sep}${execution.updateLabel}`,
					}
				: undefined,
			executionSearchTerms: execution.searchTerms,
			recentUpdateSearchTerms: recentUpdate.searchTerms,
			recentUpdateWarning: recentUpdate.warning
				? {
						label: recentUpdate.label,
						tone: recentUpdate.tone,
						description: `${recentUpdate.label}${recentUpdate.meta ? ` · ${recentUpdate.meta}` : ''}`,
					}
				: undefined,
			availability: entry.availability,
			autoStart: entry.autoStart,
			desiredState: entry.desiredState,
			lifecycleState: entry.lifecycleState,
		}
	}
	return snapshot
}

export const catalogGroups = (sections: readonly PluginCatalogSection[]): GroupConfig[] =>
	sections.map((section) => ({
		groupId: section.sectionId,
		name: section.name,
		pluginIds: section.nodes.map(formatPluginNodeRoute),
	}))

export const buildOverview = (
	catalog: PluginCatalogSnapshot,
	locale: Locale = baseLocale,
): OverviewSnapshot => {
	const summaryStatuses = toStatuses(catalog.plugins, locale)
	const statusCounts: StatusCounts = { running: 0, stopped: 0, unavailable: 0 }
	let attentionCount = 0
	for (const entry of Object.values(summaryStatuses)) {
		if (entry.availability === 'unavailable') {
			statusCounts.unavailable += 1
		} else if (entry.lifecycleState === 'running') {
			statusCounts.running += 1
		} else {
			statusCounts.stopped += 1
		}
		if (entry.presentation.blocking) {
			attentionCount += 1
		}
	}

	return {
		statuses: summaryStatuses,
		groups: catalogGroups(catalog.sections),
		total: catalog.summary.total,
		statusCounts,
		attentionCount,
	}
}

export const cloneGroups = (input: GroupConfig[]): GroupConfig[] =>
	input.map((group) => ({
		groupId: group.groupId,
		name: group.name,
		pluginIds: [...group.pluginIds],
	}))

export const areGroupsEqual = (a: GroupConfig[], b: GroupConfig[]) => {
	if (a === b) return true
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i += 1) {
		const ga = a[i]
		const gb = b[i]
		if (!gb) return false
		if (ga.groupId !== gb.groupId || ga.name !== gb.name) return false
		if (!arraysEqual(ga.pluginIds, gb.pluginIds)) return false
	}
	return true
}
