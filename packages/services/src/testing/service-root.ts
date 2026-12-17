import { type RootServiceInstallation } from '@pluxel/core/host'
import { getServiceInstallationDefinition } from '@pluxel/core/internal'
import { createHost, defineHostService, type PluginHost, type HostService } from '@pluxel/host'
import { type ServiceInternalTestHostOptions } from './options'

export type ServiceInternalTestRootOptions = Readonly<{
	/** Framework test-only installation of provides before the root is created. */
	provides?: readonly RootServiceInstallation<unknown>[]
	/** Simulated physical peer for in-process Management HTTP tests. Defaults to loopback. */
	requestAddress?: (request: Request) => Readonly<{ address: string }> | null
}>

export async function createServiceTestApplication(
	options: ServiceInternalTestHostOptions = {},
	internal: ServiceInternalTestRootOptions = {},
): Promise<PluginHost> {
	for (const key of Object.keys(options))
		if (
			![
				'name',
				'coreConfig',
				'policy',
				'config',
				'externalPlugins',
				'document',
				'vaultInventory',
				'plugins',
				'env',
				'services',
				'management',
				'workbench',
			].includes(key)
		)
			throw new TypeError(`[pluxel/test] unsupported option ${key}`)
	if (options.plugins !== undefined) {
		if (!Array.isArray(options.plugins)) {
			throw new TypeError('[pluxel/test] options.plugins must be an array of plugin() declarations')
		}
		for (const entry of options.plugins) {
			if (!entry || typeof entry !== 'object') continue
			if (entry.autoStart === true) {
				throw new TypeError(
					'[pluxel/test] options.plugins supplies input bindings and policy only; start plugins explicitly with host.start() instead of autoStart: true',
				)
			}
			if (entry.forks && typeof entry.forks === 'object') {
				for (const forkEntry of Object.values(entry.forks)) {
					if (
						forkEntry &&
						typeof forkEntry === 'object' &&
						'autoStart' in forkEntry &&
						forkEntry.autoStart === true
					) {
						throw new TypeError(
							'[pluxel/test] options.plugins supplies input bindings and policy only; start forks explicitly with host.start() instead of autoStart: true',
						)
					}
				}
			}
		}
	}
	const withWorkbench = options.workbench ?? false
	const withManagement = options.management ?? withWorkbench
	if (typeof withWorkbench !== 'boolean' || typeof withManagement !== 'boolean') {
		throw new TypeError('[pluxel/test] workbench and management must be booleans')
	}
	if (withWorkbench && !withManagement) {
		throw new TypeError('[pluxel/test] Workbench requires Management')
	}
	let selectedServices = options.services
	if (selectedServices === undefined) {
		const [{ elysia }, { commands }, { nodeModules }, { workers }] = await Promise.all([
			import('../elysia'),
			import('@pluxel/commands/pluxel'),
			import('../node'),
			import('../workers'),
		])
		selectedServices = [elysia(), commands(), nodeModules(), workers()]
	}
	const services: HostService[] = [...selectedServices]
	if (withManagement) {
		const [{ managementAccess }, { management }] = await Promise.all([
			import('../management/access'),
			import('../management/index'),
		])
		services.push(managementAccess(), management({ workbench: withWorkbench }))
	}
	if (withWorkbench) {
		const { testWorkbenchService } = await import('@pluxel/workbench/internal/test')
		services.push(testWorkbenchService())
	}
	const { ElysiaRuntime } = withManagement
		? await import('../elysia/runtime')
		: { ElysiaRuntime: undefined }
	const hasElysia =
		ElysiaRuntime !== undefined &&
		services.some((service) =>
			service.provides.some(
				(installation) => getServiceInstallationDefinition(installation) === ElysiaRuntime,
			),
		)

	services.push(
		defineHostService({
			name: 'Service test transport',
			requires: hasElysia && ElysiaRuntime ? { http: ElysiaRuntime } : {},
			provides: internal.provides ?? [],
			async prepare({ ctx, effects }) {
				if (!withManagement || !hasElysia) return
				const { attachManagementHttp } = await import('../management/http-internal')
				const workbench = withWorkbench ? await import('@pluxel/workbench/server') : undefined
				await attachManagementHttp(
					ctx,
					effects,
					withWorkbench
						? {
								bindings: () => ({
									createWorkbench: (principal, identity) =>
										ctx.service(workbench!.WorkbenchHost).createSession(principal, identity),
									artifacts: workbench!.createWorkbenchArtifactHandler(ctx),
								}),
							}
						: {},
					{
						requestPeer: (request) => {
							const url = new URL(request.url)
							return {
								address: internal.requestAddress
									? internal.requestAddress(request)?.address
									: '127.0.0.1',
								secure: url.protocol === 'https:',
								origin: url.origin,
							}
						},
					},
				)
			},
		}),
	)
	return createHost({
		plugins: options.plugins,
		env: options.env,
		services,
		name: options.name ?? 'test',
		coreConfig: {
			...options.coreConfig,
			vault: options.coreConfig?.vault ?? { backend: 'encrypted' },
		},
		policy: options.policy,
		config: options.config,
		document: options.document,
		vaultInventory: options.vaultInventory,
		externalPlugins: options.externalPlugins,
	})
}
