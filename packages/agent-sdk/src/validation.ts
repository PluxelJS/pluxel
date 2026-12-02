import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
	DeploymentSchemaOptions,
	DeploymentValidationOptions as HostValidationOptions,
	DeploymentValidationReport as HostValidationReport,
} from '@pluxel/host/internal/validate-deployment'

export type { DeploymentSchemaOptions } from '@pluxel/host/internal/validate-deployment'
export type DeploymentValidationReport = HostValidationReport &
	Readonly<{
		/** Invalid findings take precedence over checks that could not be performed. */
		status: 'valid' | 'invalid' | 'unverified'
	}>
export type DeploymentValidationOptions = HostValidationOptions &
	Readonly<{
		/** Validate these candidate contents; file supplies their path for diagnostics. */
		text?: string
	}>

type ValidationModule = typeof import('@pluxel/host/internal/validate-deployment')

/** Native application loading must bind the target project's Host and Core singletons. */
async function applicationValidator(root: string): Promise<ValidationModule> {
	const project = createRequire(resolve(root, 'package.json'))
	const sdk = createRequire(import.meta.url)
	const owner = project('@pluxel/host/package.json') as { name?: string; version?: string }
	const { dependencies } = sdk('@pluxel/agent-sdk/package.json') as {
		dependencies: { '@pluxel/host': string }
	}
	const range = dependencies['@pluxel/host']
	const semver = range.startsWith('workspace:') ? undefined : await import('semver')
	if (
		owner.name !== '@pluxel/host' ||
		typeof owner.version !== 'string' ||
		(semver && !semver.satisfies(owner.version, range))
	) {
		throw Object.assign(
			new Error(
				`Cannot validate with ${owner.name}@${owner.version} from ${root}; this SDK requires @pluxel/host@${range}`,
			),
			{ code: 'PLUXEL_CAPABILITY_OWNER_INCOMPATIBLE' },
		)
	}
	const entry = project.resolve('@pluxel/host/internal/validate-deployment')
	return import(pathToFileURL(entry).href)
}

/** Check a saved file or an in-memory draft. An explicit precompiled application enables schema checks. */
export async function validateDeploymentFile(
	options: DeploymentValidationOptions,
): Promise<DeploymentValidationReport> {
	const input = { ...options, root: resolve(options.root), env: options.env && { ...options.env } }
	const validator =
		input.application === undefined
			? await import('@pluxel/host/internal/validate-deployment')
			: await applicationValidator(input.root)
	if (input.text !== undefined && typeof validator.validateDeploymentText !== 'function') {
		throw Object.assign(
			new Error(
				`The Host in ${input.root} does not support validating deployment drafts. Update the project's @pluxel/host.`,
			),
			{ code: 'PLUXEL_CAPABILITY_OWNER_INCOMPATIBLE' },
		)
	}
	const report =
		input.text === undefined
			? await validator.validateDeploymentFile(input)
			: await validator.validateDeploymentText({ ...input, text: input.text })
	return { ...report, status: validationStatus(report) }
}

function validationStatus(report: HostValidationReport): DeploymentValidationReport['status'] {
	if (
		report.document.status === 'invalid' ||
		report.policy.status === 'invalid' ||
		report.nodes.some((node) => node.status === 'invalid')
	)
		return 'invalid'
	if (
		report.policy.status === 'unverified' ||
		report.nodes.some((node) => node.status === 'unverified') ||
		report.vaultBindings.length > 0
	)
		return 'unverified'
	return 'valid'
}

/** Read the plugin's supported JSON input schema using the target project's precompiled application. */
export async function deploymentConfigJsonSchema(
	options: DeploymentSchemaOptions,
): Promise<Readonly<Record<string, unknown>>> {
	const input = { ...options, root: resolve(options.root), env: options.env && { ...options.env } }
	const validator = await applicationValidator(input.root)
	return validator.deploymentConfigJsonSchema(input)
}
