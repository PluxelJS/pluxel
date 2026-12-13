import { type Context, type RootContext, type CommitSummary } from '@pluxel/core'
import { installHostPluginDiagnostics } from './diagnostics'
import { PluginHostCoordinator, type HostPolicyCoordinatorStore } from './coordinator'
import { corePluginGraphDriver } from './driver'
import { HostPolicyStore } from './state-store'

type ControlPreparation = (signal?: AbortSignal) => Promise<void>
const controlPreparations = new WeakMap<Context['root'], ControlPreparation>()

/** Development can defer source declaration analysis until an actual contract consumer arrives. */
export function installHostControlPreparation(ctx: RootContext, prepare: ControlPreparation): void {
	controlPreparations.set(ctx, prepare)
	ctx.effects.defer(() => {
		controlPreparations.delete(ctx)
	})
}

export async function prepareHostControls(ctx: Context, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted()
	await controlPreparations.get(ctx.root)?.(signal)
	signal?.throwIfAborted()
}

const coordinators = new WeakMap<Context['root'], PluginHostCoordinator<CommitSummary>>()

/** Install one graph authority per root. The root owns its queue's teardown. */
export function installPluginHostCoordinator(
	ctx: Context,
	options: { state?: HostPolicyCoordinatorStore } = {},
): PluginHostCoordinator<CommitSummary> {
	const root = ctx.root
	if (coordinators.has(root)) throw new Error('[host] a coordinator is already installed')
	const coordinator = new PluginHostCoordinator(
		options.state ?? new HostPolicyStore(root),
		corePluginGraphDriver(root),
	)
	installHostPluginDiagnostics(root)
	coordinators.set(root, coordinator)
	root.effects.defer(
		async () => {
			await coordinator.dispose()
			coordinators.delete(root)
		},
		{ tag: 'PluginHostCoordinator', phase: 'shutdown' },
	)
	return coordinator
}

export function requirePluginHostCoordinator(ctx: Context): PluginHostCoordinator<CommitSummary> {
	const coordinator = coordinators.get(ctx.root)
	if (!coordinator) throw new Error('[host] root has no Plugin host coordinator')
	return coordinator
}

const hostPolicyStores = new WeakMap<RootContext, HostPolicyStore>()
export function installHostPolicyStore(root: RootContext, store: HostPolicyStore): void {
	hostPolicyStores.set(root, store)
	root.effects.defer(
		() => {
			hostPolicyStores.delete(root)
		},
		{ phase: 'shutdown' },
	)
}

/** The same prepared policy store used by the root's sole coordinator. */
export function requireHostPolicyStore(ctx: Context): HostPolicyStore {
	const store = hostPolicyStores.get(ctx.root)
	if (!store) throw new Error('[host] root has no Host policy store')
	return store
}
