import type { RootContext, SERVICE_ACCESS } from '@pluxel/core'
import { resolveContextService } from '@pluxel/core/internal'
import { ElysiaRuntime, HostElysiaRuntime } from './elysia/runtime'
import type { Elysia } from 'elysia'
import type { PluginHost } from '@pluxel/host'
import {
	defineHostService,
	installRootService,
	installScopeService,
	type HostService,
} from '@pluxel/host/application'
import { ElysiaApplicationDirectory } from './elysia/ElysiaApplicationDirectory'

/** Native Elysia application owned by one Plugin generation and shared with its Parts. */
export abstract class ElysiaApp {
	static readonly access = 'owner' as const
}
export interface ElysiaApp extends Elysia {
	readonly [SERVICE_ACCESS]?: 'owner'
}
export interface ElysiaDirectory {
	readonly [SERVICE_ACCESS]?: 'root'
}
export abstract class ElysiaDirectory {
	static readonly access = 'root' as const

	abstract matchesHttpRoute(request: Request): boolean
	abstract matchesHttpRoute(pathname: string, method?: string): boolean
	abstract matchesWebSocketRoute(request: Request): boolean
}

/** Install owner Elysia applications. Management, Workbench and the srvx listener are installed separately. */
export function elysia(): HostService {
	const directories = new WeakMap<RootContext, ElysiaApplicationDirectory>()
	function directoryFor(ctx: RootContext): ElysiaApplicationDirectory {
		let directory = directories.get(ctx)
		if (!directory) directories.set(ctx, (directory = new ElysiaApplicationDirectory()))
		return directory
	}
	return defineHostService({
		name: 'Elysia',
		provides: [
			installRootService(ElysiaDirectory, {
				create: (ctx) => {
					const directory = directoryFor(ctx)
					return Object.freeze({
						matchesHttpRoute: directory.matchesHttpRoute.bind(directory),
						matchesWebSocketRoute: directory.matchesWebSocketRoute.bind(directory),
					})
				},
			}),
			installScopeService(ElysiaApp, {
				create: (ctx) => directoryFor(ctx.root).applicationFor(ctx),
			}),
			installRootService(ElysiaRuntime, {
				create: (ctx) => new HostElysiaRuntime(ctx, directoryFor(ctx)),
			}),
		],
		prepare: ({ ctx, effects }) => {
			effects.defer(
				() => (resolveContextService(ctx, ElysiaRuntime) as HostElysiaRuntime).close(),
				{
					tag: 'ElysiaEndpoints',
					phase: 'shutdown',
				},
			)
		},
		lifecycle: (ctx) => directoryFor(ctx).lifecycleHooks,
	})
}

/** Fetch handler for a Host with elysia() installed; the caller owns the transport and Host cleanup. */
export function createElysiaHandler(host: PluginHost): (request: Request) => Promise<Response> {
	const server = resolveContextService(host.ctx, ElysiaRuntime)
	return server.fetch.bind(server)
}
