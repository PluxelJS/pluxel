import type { Context, PluginContext } from '../../context/Context'
import { requirePluginService } from '../../internal/plugin-service'
import { isPluginRef, type PluginRef } from '../runtime/definition'
import type { PluginCleanup } from './BasePlugin'

/** Consumer-owned child Context for one attachment to a running provider. */
export interface PluginAttachmentContext extends PluginContext {
	readonly signal: AbortSignal
}

/** Init-time declarations shared by a Plugin and each of its Part occurrences. */
export class OptionalPluginBindings {
	constructor(
		private readonly ctx: Context,
		private readonly isInitActive: () => boolean,
		private readonly partPath: readonly string[] = [],
	) {}

	/** Provider availability or replacement restarts this Plugin and its required dependents. */
	optional<T>(ref: PluginRef<T>): T | undefined {
		this.assertDeclaration(ref)
		return requirePluginService(this.ctx).resolvePluginRef(ref, this.ctx)
	}

	/** Run setup once per ready pair. Either endpoint withdrawing releases this attachment. */
	attachTo<T>(
		ref: PluginRef<T>,
		setup: (provider: T, ctx: PluginAttachmentContext) => PluginCleanup,
	): void
	attachTo<T>(
		ref: PluginRef<T>,
		setup: (provider: T, ctx: PluginAttachmentContext) => PluginCleanup,
		site?: number,
	): void {
		this.assertDeclaration(ref)
		if (
			typeof setup !== 'function' ||
			site === undefined ||
			!Number.isSafeInteger(site) ||
			site < 0
		)
			throw new TypeError('[pluxel/core] attachTo requires a lowered declaration in init()')
		requirePluginService(this.ctx).registerAttachment(this.ctx, this.partPath, ref, site, setup)
	}

	private assertDeclaration<T>(ref: PluginRef<T>): void {
		if (!this.isInitActive())
			throw new Error('[pluxel/core] Optional Plugin declarations are only available during init()')
		if (!isPluginRef(ref))
			throw new TypeError('[pluxel/core] Expected a lowered module-level PluginRef')
	}
}
