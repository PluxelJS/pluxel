import { resolve } from 'node:path'
import { resolveSourceRegistryPath } from './source/config'
import { diagnoseSourceWorkspacePlan } from './source/execution'
import { createSourceWorkspacePlan, type SourceWorkspacePlan } from './source/plan'
import { diagnoseWorkspaceDependencies, readDependencyPolicy } from './workspace/dependencies'
import { diagnoseWorkspaceGovernance } from './workspace/governance'
import {
	assertDevelopmentBinding,
	developmentSource,
	diagnoseDevelopmentWorkspace,
} from './workspace/setup'

export interface DoctorDiagnostics {
	errors: string[]
	warnings: string[]
}

export interface SourceDoctorOptions {
	root: string
	configPath?: string
	registryPath?: string
}

export interface SourceDoctorDiagnostics extends DoctorDiagnostics {
	plan: SourceWorkspacePlan
}

export function isArchiveSourceMode(): boolean {
	const mode = process.env.PLUXEL_SOURCE_MODE
	if (mode !== undefined && mode !== 'git' && mode !== 'archive') {
		throw new Error(`Unknown PLUXEL_SOURCE_MODE: ${mode}`)
	}
	return mode === 'archive'
}

export async function diagnoseWorkspaceDoctor(root: string): Promise<DoctorDiagnostics> {
	const resolvedRoot = resolve(root)
	const diagnostics = diagnoseWorkspaceGovernance(resolvedRoot)
	diagnostics.errors.push(...(await diagnoseWorkspaceDependencies(resolvedRoot)))
	return diagnostics
}

export async function diagnoseSourceDoctor(
	options: SourceDoctorOptions,
): Promise<SourceDoctorDiagnostics> {
	const resolvedRoot = resolve(options.root)
	const source = developmentSource()
	if (source.kind !== 'git') {
		throw new Error(
			'Source workspaces require the CLI from a Pluxel Git checkout; npm users run pluxel workspace setup',
		)
	}
	assertDevelopmentBinding(resolvedRoot, source)
	const plan = await createSourceWorkspacePlan({
		root: resolvedRoot,
		configPath: options.configPath,
		registryPath: resolveSourceRegistryPath(options.registryPath),
	})
	const diagnostics = await diagnoseSourceWorkspacePlan(plan)
	diagnostics.errors.push(...diagnoseDevelopmentWorkspace(plan.root))
	const targetRoots = [...new Set([plan.root, ...plan.checkouts.map((checkout) => checkout.root)])]
	const policy = readDependencyPolicy(source)
	const depDiagnostics = await Promise.all(
		targetRoots.map((targetRoot) =>
			diagnoseWorkspaceDependencies(targetRoot, source, false, policy),
		),
	)
	for (const errors of depDiagnostics) diagnostics.errors.push(...errors)
	return { plan, errors: diagnostics.errors, warnings: diagnostics.warnings }
}
