import { readNativeWorkbenchArtifacts } from './services/workbench/loaded-artifacts'
import { defineHostService, type HostService } from '@pluxel/host'
import { assertWorkbenchApplicationRuntime } from '@pluxel/host/internal/shared-runtime'
import { installOwnerViewService, installRootService } from '@pluxel/core/host'
import type { Context } from '@pluxel/core'
import { isPluginGenerationContext, resolveContextService } from '@pluxel/core/internal'
import {
	createWorkbenchHostFacade,
	readWorkbenchBackend,
	type WorkbenchServiceOptions,
	type WorkbenchBackend,
} from './services/workbench'
import type {
	AnyWorkbenchDefinition,
	PluginWorkbench,
	WorkbenchPublishBindings,
} from './workbench/definition'
import { Workbench, WorkbenchHost } from './token'
import { readWorkbenchShortcutInputs } from './workbench/shortcuts'

/** @internal Runtime tests and trusted assemblies may supply the backend implementation. */
export function createWorkbenchService(
	options: WorkbenchServiceOptions,
	createBackend: (root: Context, options: WorkbenchServiceOptions) => WorkbenchBackend,
): HostService {
	const snapshot: WorkbenchServiceOptions = Object.freeze({
		...options,
		...(options.artifacts ? { artifacts: Object.freeze({ ...options.artifacts }) } : {}),
		initialShortcuts: readWorkbenchShortcutInputs(
			options.initialShortcuts === undefined ? [] : options.initialShortcuts,
		),
	})
	return defineHostService({
		name: 'Workbench',
		provides: [
			installRootService(WorkbenchHost, {
				create: (root) => createWorkbenchHostFacade(createBackend(root, snapshot)),
			}),
			installOwnerViewService(Workbench, {
				createRoot: (root) => readWorkbenchBackend(resolveContextService(root, WorkbenchHost)),
				createView: (backend, owner): PluginWorkbench =>
					Object.freeze({
						publish<const Definition extends AnyWorkbenchDefinition>(
							definition: Definition,
							...bindings: WorkbenchPublishBindings<Definition>
						) {
							if (!isPluginGenerationContext(owner)) {
								throw new Error(
									'[workbench] Publish Workbench entries from the owning Plugin generation.',
								)
							}
							return backend.publish(owner, definition, ...bindings)
						},
					}),
			}),
		],
		lifecycle: (root) =>
			readWorkbenchBackend(resolveContextService(root, WorkbenchHost)).registry.lifecycleHooks,
		async prepare({ ctx, plugins, applicationEntry }) {
			if (applicationEntry !== undefined) assertWorkbenchApplicationRuntime(applicationEntry)
			const backend = readWorkbenchBackend(resolveContextService(ctx, WorkbenchHost))
			await backend.prepare()
			for (const candidate of await readNativeWorkbenchArtifacts(plugins)) {
				const prepared = await backend.artifactCoordinator.prepareCandidate(candidate)
				backend.artifactCoordinator.commitPrepared(prepared)
			}
		},
	})
}
