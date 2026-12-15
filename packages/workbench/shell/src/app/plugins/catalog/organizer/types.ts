import type { PluginNodeAddress } from '@pluxel/core'
import type { PluginStatusPresentation } from '../../pluginOverviewModel'
import type { PluginPresentationTone } from '../../pluginExecutionPresentation'

export type PluginStatuses = { [name: string]: PluginStatus }

type CatalogBadge = Readonly<{ label: string; tone: PluginPresentationTone; description: string }>

export interface PluginStatus {
	presentation: PluginStatusPresentation
	id: string
	address: PluginNodeAddress
	reference: string
	name?: string
	definitionLabel: string
	packageName?: string
	sourceSpace?: string
	sourcePath?: string
	exportName: string
	executionBadge?: CatalogBadge
	executionSearchTerms: readonly string[]
	recentUpdateSearchTerms: readonly string[]
	recentUpdateWarning?: CatalogBadge
	availability: 'available' | 'unavailable'
	autoStart: boolean
	desiredState: 'running' | 'stopped'
	lifecycleState: 'running' | 'stopped'
}

export interface GroupConfig {
	groupId: string
	name: string
	pluginIds: string[]
}
