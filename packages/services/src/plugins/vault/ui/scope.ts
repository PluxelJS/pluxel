import type { RuntimeSecurityClient } from '@pluxel/services/management/client'
import { createWorkbenchRenderer, type WorkbenchShellFacade } from '@pluxel/workbench/react'
import { VaultWorkbench } from '../workbench.ts'

export type VaultPluginOption = Readonly<{
	reference: string
	label: string
	lifecycleState: 'running' | 'stopped'
}>

export const vaultScope = createWorkbenchRenderer(VaultWorkbench.overview)
function managementOf(host: WorkbenchShellFacade) {
	if (!host.management) throw new Error('This Workbench host does not provide management access')
	return host.management
}

export function securityOf(host: WorkbenchShellFacade): RuntimeSecurityClient {
	return managementOf(host).security
}

export const overviewQuery = vaultScope.query(({ host }) => ({
	queryKey: ['vault', 'overview'],
	queryFn: async () => {
		const overview = await securityOf(host).readOverview()
		return overview.vault
	},
}))
export const vaultScopesQuery = vaultScope.query(({ host }) => ({
	queryKey: ['vault', 'scopes'],
	queryFn: () => securityOf(host).vault.scopes(),
}))

export const vaultPluginsQuery = vaultScope.query(({ host }) => ({
	queryKey: ['vault', 'plugins'],
	queryFn: async (): Promise<readonly VaultPluginOption[]> => {
		const snapshot = await managementOf(host).catalog.snapshot()
		return snapshot.plugins.map((entry) => ({
			reference: entry.reference,
			label: entry.label.text,
			lifecycleState: entry.lifecycleState,
		}))
	},
	staleTime: 15_000,
}))
