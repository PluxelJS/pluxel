/** Ordinary Node tools. Source and deployment operations work against the caller's local files. */
export * from '@pluxel/rolldown/internal/agent'
export type * from '@pluxel/rolldown/internal/control-inspection'
export type * from '@pluxel/host/internal/deployment-file'
export * from './client'
export * from './validation'

import { resolve } from 'node:path'
import type {
	DeploymentConfigDraft,
	DeploymentConfigDraftOptions,
	DeploymentConfigPatch,
	DeploymentFileSnapshot,
} from '@pluxel/host/internal/deployment-file'
import type { ControlCatalog } from '@pluxel/rolldown/internal/control-inspection'

/** Inspect a build's control directory or the snapshotRoot returned by syncPluginControl(). */
export async function openControl(root: string): Promise<ControlCatalog> {
	const control = await import('@pluxel/rolldown/internal/control-inspection')
	return control.openControl(root)
}

// The owner is available synchronously once a snapshot has been read, so a patch captures
// the caller's changes before the next event-loop turn.
let files: typeof import('@pluxel/host/internal/deployment-file') | undefined

/** Read one deployment file for locating nodes and preparing edits. */
export async function readDeploymentFile(file: string): Promise<DeploymentFileSnapshot> {
	const path = resolve(file)
	files ??= await import('@pluxel/host/internal/deployment-file')
	return files.readDeploymentFile(path)
}

/** Prepare a batch against the same snapshot and return the candidate text and diff. */
export async function patchDeploymentConfig(
	snapshot: DeploymentFileSnapshot,
	changes: readonly DeploymentConfigPatch[],
	options?: DeploymentConfigDraftOptions,
): Promise<DeploymentConfigDraft> {
	const owner = files ?? (await import('@pluxel/host/internal/deployment-file'))
	return owner.patchDeploymentConfig(snapshot, changes, options)
}

/** Commit the draft to its original file if its baseline is still current. */
export async function writeDeploymentFile(draft: DeploymentConfigDraft): Promise<void> {
	const owner = files ?? (await import('@pluxel/host/internal/deployment-file'))
	return owner.writeDeploymentFile(draft)
}
