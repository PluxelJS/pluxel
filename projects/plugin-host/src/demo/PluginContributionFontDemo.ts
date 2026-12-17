import { type Workbench, validateWorkbenchPortableValue } from '@pluxel/workbench'

import { BasePlugin, Plugin, PLUXEL_SPEC, defineServiceRef } from '@pluxel/core'
import { RpcTarget } from 'capnweb'
import {
	FontConsumerWorkbench,
	FontManagerWorkbench,
	type FontCatalogApi,
	type FontSelectionApi,
} from './PluginContributionFontDemo.workbench'
import {
	ConsumerAppearanceConfig,
	FONT_SETS,
	readFontRef,
	toFontRef,
	type FontRef,
	type FontSet,
} from './PluginContributionFontDemo.shared'

const WorkbenchRef = defineServiceRef<Workbench>()
@Plugin()
export class PluginContributionFontManager extends BasePlugin {
	override init(): void {
		this.ctx.service(WorkbenchRef)?.publish(FontManagerWorkbench, {
			selection: () => new FontCatalogTarget(),
		})
	}
}

@Plugin()
export class PluginContributionFontConsumer extends BasePlugin {
	static readonly [PLUXEL_SPEC] = {
		forkable: true,
		config: ConsumerAppearanceConfig,
	} as const
	readonly config = this.$use.config(ConsumerAppearanceConfig)
	private fontSetRef: FontRef | null = null

	constructor(private readonly fontManager: PluginContributionFontManager) {
		super()
	}

	override init(): void {
		const configured = readFontRef(this.config.fontSetRef)
		this.fontSetRef = configured ? toFontRef(configured) : null
		this.ctx.service(WorkbenchRef)?.publish(FontConsumerWorkbench, {
			appearanceFont: {
				provider: this.fontManager,
				consumer: () => new FontSelectionTarget(this),
			},
		})
	}

	currentFont(): FontRef | null {
		return readFontRef(this.fontSetRef)
	}

	setFont(ref: FontRef | null): FontRef | null {
		this.fontSetRef = ref ? toFontRef(ref) : null
		return this.currentFont()
	}
}

class FontCatalogTarget extends RpcTarget implements FontCatalogApi {
	listDto(): readonly FontSet[] {
		return validateWorkbenchPortableValue(FONT_SETS)
	}
}

class FontSelectionTarget extends RpcTarget implements FontSelectionApi {
	constructor(private readonly consumer: PluginContributionFontConsumer) {
		super()
	}

	currentDto(): FontRef | null {
		return validateWorkbenchPortableValue(this.consumer.currentFont())
	}

	set(ref: FontRef | null): void {
		this.consumer.setFont(ref)
	}
}
