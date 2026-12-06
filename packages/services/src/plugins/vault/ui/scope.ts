import type { RuntimeSecurityClient } from '@pluxel/services/management/client'
import { createWorkbenchRenderer, type WorkbenchHostFacade } from '@pluxel/workbench/react'
import { VaultWorkbench } from '../workbench.ts'

export type VaultPluginOption = Readonly<{
	reference: string
	label: string
	lifecycleState: 'running' | 'stopped'
}>

export const vaultScope = createWorkbenchRenderer(VaultWorkbench.overview)
export function securityOf(host: WorkbenchHostFacade): RuntimeSecurityClient {
	if (!host.management) throw new Error('This Workbench host does not provide management access')
	return host.management.security
}
export const overviewQuery = vaultScope.query(({ host }) => ({
	queryKey: ['vault', 'overview'],
	queryFn: async () => {
		const overview = await securityOf(host).readOverview()
		return overview.vault
	},
}))
export const vaultPluginsQuery = vaultScope.query(({ host }) => ({
	queryKey: ['vault', 'plugins'],
	queryFn: async (): Promise<readonly VaultPluginOption[]> => {
		if (!host.management) return []
		try {
			const snapshot = await host.management.catalog.snapshot()
			return snapshot.plugins.map((entry) => ({
				reference: entry.reference,
				label: entry.label.text,
				lifecycleState: entry.lifecycleState,
			}))
		} catch {
			return []
		}
	},
	staleTime: 15_000,
}))
