import { definePluginRef } from '@pluxel/core'
import type { RpcTarget } from 'capnweb'
import { workbench } from '@pluxel/workbench'
import type {
	PluginContributionFontConsumer,
	PluginContributionFontManager,
} from './PluginContributionFontDemo'
import type { FontRef, FontSet } from './PluginContributionFontDemo.shared'

const FontManagerRef = definePluginRef<PluginContributionFontManager>()
const FontConsumerRef = definePluginRef<PluginContributionFontConsumer>()

export interface FontCatalogApi extends RpcTarget {
	listDto(): readonly FontSet[]
}

export interface FontSelectionApi extends RpcTarget {
	currentDto(): FontRef | null
	set(ref: FontRef | null): void
}

export const FontManagerWorkbench = workbench.define({
	owner: FontManagerRef,
	moduleUrl: import.meta.url,
	entries: {
		selection: workbench.attachment<FontCatalogApi, FontSelectionApi>({
			renderer: './PluginContributionFontDemo/ui/selection.tsx',
		}),
	},
})

export const FontConsumerWorkbench = workbench.define({
	owner: FontConsumerRef,
	moduleUrl: import.meta.url,
	entries: {
		appearanceFont: FontManagerWorkbench.selection.place({
			kind: 'tab',
			label: 'Typography',
			icon: 'typography',
			group: {
				id: 'typography',
				label: 'Typography',
				icon: 'typography',
			},
			order: 40,
		}),
	},
})
