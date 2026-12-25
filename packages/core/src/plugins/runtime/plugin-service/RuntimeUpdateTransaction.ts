import type { ConcretePluginDefinitionCandidate } from '../definition'
import type { PluginDefinitionAddress, PluginNodeAddress } from '../identity'
import type { CommitSummary } from './CommitPlan'

const DEFAULT_RUNTIME_UPDATE_REASON: RuntimeUpdateReason = 'runtime-update'
const CLOSED_MESSAGE = 'Core Plugin update transaction is already closed'
const PREPARED_MESSAGE = 'Core Plugin update transaction is already prepared'

export type CascadeOptions = { cascadeDependents?: boolean }
export type RuntimeUpdateReason = string
export type RuntimeUpdateOptions = { reason?: RuntimeUpdateReason }
export type RuntimeUpdateCommitResult =
	| { ok: true; val: CommitSummary }
	| { ok: false; err: unknown }
export type PreparedRuntimeUpdateCommitOptions = Readonly<{
	/** Runs synchronously and exactly once when the prepared Core graph becomes committed fact. */
	onGraphCommitted?: () => void
}>

export interface PreparedRuntimeUpdate {
	readonly reason: RuntimeUpdateReason
	commit(options?: PreparedRuntimeUpdateCommitOptions): Promise<RuntimeUpdateCommitResult>
	rollback(): void
}

interface RuntimeUpdateEdits {
	materializeNode(address: PluginNodeAddress, candidate: ConcretePluginDefinitionCandidate): void
	dematerializeNode(address: PluginNodeAddress, options?: CascadeOptions): void
	restartNode(address: PluginNodeAddress): void
	replaceDefinition(
		address: PluginDefinitionAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): void
	setProviderDefault(token: PluginDefinitionAddress, provider: PluginNodeAddress | null): void
	setDependencyOverride(
		consumer: PluginNodeAddress,
		requirement: PluginDefinitionAddress,
		provider: PluginNodeAddress | null,
	): void
}

export interface RuntimeUpdateTransaction extends RuntimeUpdateEdits {
	readonly reason: RuntimeUpdateReason
	prepare(): PreparedRuntimeUpdate
	commit(options?: PreparedRuntimeUpdateCommitOptions): Promise<RuntimeUpdateCommitResult>
	rollback(): void
}

export interface RuntimeUpdateController extends RuntimeUpdateEdits {
	prepareDraft(tx: RuntimeUpdateTransaction): PreparedRuntimeUpdate['commit']
	rollbackDraft(tx: RuntimeUpdateTransaction): void
}

export class PluginRuntimeUpdateTransaction implements RuntimeUpdateTransaction {
	readonly reason: RuntimeUpdateReason
	private state: 'open' | PreparedRuntimeUpdate | 'closed' = 'open'

	constructor(
		private readonly controller: RuntimeUpdateController,
		options: RuntimeUpdateOptions = {},
	) {
		this.reason = options.reason ?? DEFAULT_RUNTIME_UPDATE_REASON
	}

	materializeNode(address: PluginNodeAddress, candidate: ConcretePluginDefinitionCandidate): void {
		this.assertOpen()
		this.controller.materializeNode(address, candidate)
	}

	dematerializeNode(address: PluginNodeAddress, options?: CascadeOptions): void {
		this.assertOpen()
		this.controller.dematerializeNode(address, options)
	}

	restartNode(address: PluginNodeAddress): void {
		this.assertOpen()
		this.controller.restartNode(address)
	}

	replaceDefinition(
		address: PluginDefinitionAddress,
		candidate: ConcretePluginDefinitionCandidate,
	): void {
		this.assertOpen()
		this.controller.replaceDefinition(address, candidate)
	}

	setProviderDefault(token: PluginDefinitionAddress, provider: PluginNodeAddress | null): void {
		this.assertOpen()
		this.controller.setProviderDefault(token, provider)
	}

	setDependencyOverride(
		consumer: PluginNodeAddress,
		requirement: PluginDefinitionAddress,
		provider: PluginNodeAddress | null,
	): void {
		this.assertOpen()
		this.controller.setDependencyOverride(consumer, requirement, provider)
	}

	prepare(): PreparedRuntimeUpdate {
		if (typeof this.state === 'object') return this.state
		this.assertOpen()
		const commit = this.controller.prepareDraft(this)
		const prepared: PreparedRuntimeUpdate = {
			reason: this.reason,
			commit: (options) => {
				if (this.state !== prepared) throw new Error('Prepared Core Plugin update is closed')
				// Both handles are consumed synchronously, before the queued commit can yield.
				this.state = 'closed'
				return commit(options)
			},
			rollback: () => this.rollback(),
		}
		this.state = prepared
		return prepared
	}

	commit(options?: PreparedRuntimeUpdateCommitOptions): Promise<RuntimeUpdateCommitResult> {
		return this.prepare().commit(options)
	}

	rollback(): void {
		if (this.state === 'closed') return
		this.state = 'closed'
		this.controller.rollbackDraft(this)
	}

	private assertOpen(): void {
		if (this.state === 'closed') throw new Error(CLOSED_MESSAGE)
		if (this.state !== 'open') throw new Error(PREPARED_MESSAGE)
	}
}
