import type { PluginStatusSnapshot } from '@pluxel/services/management/client'
import { createContext, useContext } from 'react'
import type { PluginDependencyDetail } from '../pluginDependencyGraphSelectors'

export interface PluginScopeContextValue {
	dependencyGraph: Readonly<{
		detail: PluginDependencyDetail | null
		isLoading: boolean
		isStale: boolean
		error?: string
	}>
	status: PluginStatusSnapshot
	refetch: () => Promise<void>
}

const Ctx = createContext<PluginScopeContextValue | null>(null)

export const PluginScopeProvider = Ctx.Provider

export function usePluginScope(): PluginScopeContextValue {
	const ctx = useContext(Ctx)
	if (!ctx) throw new Error('usePluginScope must be used within a PluginScopeProvider')
	return ctx
}
