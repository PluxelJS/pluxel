/** Framework service integration only; no optional backend or transport dependencies. */
import { defineServiceRef, type Context } from '@pluxel/core'
import { resolveContextService } from '@pluxel/core/internal'
import type { WorkbenchHost } from '@pluxel/workbench/server'
import { ElysiaRuntime } from './elysia/runtime'
import { NodeModuleHost } from './node/token'

export { pinOwnerContext } from './internal/owner-view'

export { ElysiaRuntime }
export type { ElysiaApplicationCarrier } from './elysia/elysia-application-carrier'

const NodeModuleHostRef = defineServiceRef<NodeModuleHost>()
const ElysiaRuntimeRef = defineServiceRef<ElysiaRuntime>()
const WorkbenchHostRef = defineServiceRef<WorkbenchHost>()

/** @internal Optional service probe shared with development Vite adapters and test harnesses. */
export function resolveOptionalNodeModuleHost(ctx: Context): NodeModuleHost | undefined {
	return ctx.root.service(NodeModuleHostRef)
}

/** @internal Required service lookup shared with development Vite adapters. */
export function resolveNodeModuleHost(ctx: Context): NodeModuleHost {
	return ctx.root.service(NodeModuleHostRef) ?? ctx.root.service(NodeModuleHost)
}

/** @internal Required service lookup shared with development Vite adapters. */
export function resolveElysiaRuntime(ctx: Context): ElysiaRuntime {
	return ctx.root.service(ElysiaRuntimeRef) ?? resolveContextService(ctx, ElysiaRuntime)
}

/** @internal Optional service probe shared with development Vite adapters. */
export function hasInstalledElysiaRuntime(ctx: Context): boolean {
	return ctx.root.service(ElysiaRuntimeRef) !== undefined
}

/** @internal Optional service probe shared with development Vite adapters. */
export function hasInstalledWorkbenchHost(ctx: Context): boolean {
	return ctx.root.service(WorkbenchHostRef) !== undefined
}
