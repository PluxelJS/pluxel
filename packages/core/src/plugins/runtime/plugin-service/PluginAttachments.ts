import type { Context, PluginContext } from '../../../context/Context'
import type { ResolvedCoreExecutionConfig } from '../../../context/plugin-execution'
import { createOwnerContext } from '../../../context/context-factory'
import { contextState } from '../../../context/context-state'
import { coreContextScope } from '../../../context/core-context'
import {
	closeConsumerInvocations,
	closeOwnerInvocations,
	ownerInvocationSignal,
	waitConsumerInvocations,
} from '../../../internal/owner-invocations'
import {
	EffectsService,
	invokeDisposableLike,
	isDisposableLike,
} from '../../../services/effects/EffectsService'
import {
	type BasePlugin,
	generationAttachmentDrains,
	getPluginGenerationContext,
	type PluginCleanup,
} from '../../composition/BasePlugin'
import { createAttachmentGenerationView } from '../../composition/caller-view'
import { inheritPinnedPluginInfo } from '../../composition/context-projection'
import type { PluginAttachmentContext } from '../../composition/PluginInit'
import {
	pluginDefinitionIndexKey,
	pluginDefinitionAddressEqual,
	type PluginDefinitionAddress,
	type PluginNodeAddress,
} from '../identity'

type Binding = {
	owner: Context
	generation: Context
	partPath: readonly string[]
	definition: PluginDefinitionAddress
	site: number
	setup(provider: BasePlugin, ctx: PluginAttachmentContext): PluginCleanup
	attempted?: WeakRef<BasePlugin>
	close?: () => Promise<void>
}
export type AttachmentFailure = {
	consumer: PluginNodeAddress
	target: PluginDefinitionAddress
	partPath: readonly string[]
	site: number
	phase: 'setup' | 'cleanup'
	error: unknown
}

type ReportFailure = (failure: AttachmentFailure) => void

function createAttachmentContext(binding: Binding): PluginAttachmentContext {
	const ctx = createOwnerContext(
		binding.owner,
		`${binding.owner.name}.attachTo@${binding.site}`,
		(child) => ({
			logger: binding.owner.logger,
			effects: new EffectsService(child),
		}),
	) as PluginAttachmentContext
	inheritPinnedPluginInfo(ctx, binding.owner)
	contextState(ctx).signal = ownerInvocationSignal(ctx)
	return Object.preventExtensions(ctx)
}

/** Attachments observe exact default providers without adding graph ordering or restart edges. */
export class PluginAttachments {
	private readonly targets = new Map<string, Set<Binding>>()
	private readonly pending = new Set<Binding>()
	private readonly draining = new Set<Binding>()

	constructor(
		private readonly execution: ResolvedCoreExecutionConfig,
		private readonly captureReport: () => ReportFailure,
	) {}

	add(
		owner: Context,
		partPath: readonly string[],
		definition: PluginDefinitionAddress,
		site: number,
		setup: Binding['setup'],
	): void {
		const key = pluginDefinitionIndexKey(definition)
		const binding: Binding = {
			owner,
			generation: coreContextScope(owner),
			partPath,
			definition,
			site,
			setup,
		}
		owner.effects.defer(() => {
			this.pending.delete(binding)
			const bindings = this.targets.get(key)
			bindings?.delete(binding)
			if (bindings?.size === 0) this.targets.delete(key)
			return binding.close?.()
		})
		let bindings = this.targets.get(key)
		if (!bindings) this.targets.set(key, (bindings = new Set()))
		bindings.add(binding)
		this.pending.add(binding)
	}

	async settle(
		started: Iterable<PluginNodeAddress>,
		resolve: (definition: PluginDefinitionAddress) => BasePlugin | undefined,
		current: (owner: Context) => boolean,
	): Promise<void> {
		for (const address of started) {
			if (address.variant !== 'default') continue
			const bindings = this.targets.get(pluginDefinitionIndexKey(address.definition))
			if (bindings) for (const binding of bindings) this.pending.add(binding)
		}
		for (const binding of this.pending) {
			this.pending.delete(binding)
			if (!current(binding.generation)) continue
			const provider = resolve(binding.definition)
			if (!provider || binding.attempted?.deref() === provider) continue
			binding.attempted = new WeakRef(provider)
			if (binding.close || this.previousGenerationDraining(binding)) {
				// The previous generation exceeded its drain deadline. Its registrations still exist.
				this.failure(
					this.captureReport(),
					binding,
					'setup',
					new Error('Previous attachTo cleanup is still running'),
				)
				continue
			}
			await this.open(binding, provider)
		}
	}

	private previousGenerationDraining(binding: Binding): boolean {
		// A replacing consumer has a new Binding, and edits can move the declaration's offset.
		for (const previous of this.draining) {
			if (
				previous.generation !== binding.generation &&
				previous.generation.pluginInfo!.nodeSlot === binding.generation.pluginInfo!.nodeSlot &&
				pluginDefinitionAddressEqual(previous.definition, binding.definition)
			)
				return true
		}
		return false
	}

	private async open(binding: Binding, provider: BasePlugin): Promise<void> {
		const ctx = createAttachmentContext(binding)
		const consumerAttachments = generationAttachmentDrains(binding.generation)
		const providerAttachments = generationAttachmentDrains(getPluginGenerationContext(provider))
		let view: ReturnType<typeof createAttachmentGenerationView> | undefined
		let closing: Promise<void> | undefined
		let unowned: Exclude<PluginCleanup, void> | undefined
		const dispose = async (drained: void | Promise<void>, report: ReportFailure) => {
			try {
				await drained
				await waitConsumerInvocations(ctx)
				// A callback can close or freeze its effects before returning a registration.
				if (unowned) {
					try {
						if (typeof unowned === 'function') await unowned()
						else await invokeDisposableLike(unowned)
					} catch (error) {
						this.failure(report, binding, 'cleanup', error)
					}
				}
				await ctx.effects.dispose()
			} catch (error) {
				this.failure(report, binding, 'cleanup', error)
			} finally {
				await closeConsumerInvocations(ctx)
				view?.revoke()
				this.draining.delete(binding)
				consumerAttachments.delete(close)
				providerAttachments.delete(close)
				binding.close = undefined
			}
		}
		const close = () => {
			if (!closing) {
				// Install the shared drain before notifying synchronous abort listeners.
				let drained: void | Promise<void>
				const report = this.captureReport()
				closing = Promise.resolve().then(() => dispose(drained, report))
				this.draining.add(binding)
				drained = closeOwnerInvocations(ctx)
			}
			return closing
		}
		binding.close = close
		consumerAttachments.add(close)
		providerAttachments.add(close)
		try {
			view = createAttachmentGenerationView(provider, ctx)
			const resource = binding.setup(view.provider, ctx)
			if (typeof resource === 'function' || isDisposableLike(resource)) {
				unowned = resource
				if (typeof resource === 'function') ctx.effects.defer(resource)
				else ctx.effects.own(resource)
				unowned = undefined
			} else if (resource !== undefined) {
				// A JS author may still return a rejecting promise despite the synchronous signature.
				void Promise.resolve(resource).catch((): undefined => undefined)
				throw new TypeError(
					'[pluxel/core] attachTo setup must synchronously return void, a cleanup or a disposable',
				)
			}
		} catch (error) {
			const report = this.captureReport()
			this.failure(report, binding, 'setup', error)
			// Setup runs outside either generation's actor. Apply the same drain budget to rollback.
			if (this.execution.hasPlatformDeadline?.()) return close()
			const { drainTimeoutMs } = this.execution
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					close(),
					new Promise<void>((resolve) => {
						timer = setTimeout(() => {
							this.failure(
								report,
								binding,
								'cleanup',
								new Error(`attachTo rollback timed out after ${drainTimeoutMs}ms`),
							)
							resolve()
						}, drainTimeoutMs)
					}),
				])
			} finally {
				clearTimeout(timer)
			}
		}
	}

	private failure(
		report: ReportFailure,
		binding: Binding,
		phase: AttachmentFailure['phase'],
		error: unknown,
	): void {
		report({
			consumer: (binding.generation as PluginContext).pluginInfo.nodeAddress,
			target: binding.definition,
			partPath: binding.partPath,
			site: binding.site,
			phase,
			error,
		})
	}
}
