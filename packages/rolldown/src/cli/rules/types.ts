import type { PluginDependencyMode } from '../../compiler/semantics'

export interface RuleContext {
	packageJsonPath: string
	pluginUsages: Map<string, PluginDependencyMode>
	workbenchArtifacts?: boolean
	artifactRoot?: string
	control?: boolean
	workbenchCapnwebVersion?: string
}

export type RuleMessages = string[] | undefined
