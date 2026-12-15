import { existsSync, realpathSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { diagnoseSourceDoctor, diagnoseWorkspaceDoctor, isArchiveSourceMode } from './doctor-core'
import { archiveDoctor } from './source/archive'

export interface DevelopmentDoctorOptions {
	root: string
	mode: 'workspace' | 'source'
	consumerRoot?: string
}

export interface DevelopmentDoctorResult {
	warnings: string[]
}

function locateCliPackageRoot(moduleUrl: string): string {
	let directory = dirname(realpathSync(fileURLToPath(moduleUrl)))
	for (;;) {
		if (existsSync(resolve(directory, 'package.json'))) return directory
		const parent = dirname(directory)
		if (parent === directory) throw new Error('Cannot locate @pluxel/cli package root')
		directory = parent
	}
}

async function verifyLauncherPreflight(
	packageRoot: string,
	root: string,
	consumerRoot: string,
): Promise<void> {
	const owningCheckout = resolve(packageRoot, '../..')
	const isGitCli =
		existsSync(resolve(owningCheckout, '.git')) &&
		existsSync(resolve(owningCheckout, 'pnpm-workspace.yaml')) &&
		existsSync(resolve(packageRoot, 'src/cli.ts'))

	let directory = root
	for (;;) {
		if (
			process.env.PLUXEL_SOURCE_MODE === 'archive' &&
			(existsSync(resolve(directory, 'pluxel.sources.jsonc')) ||
				existsSync(resolve(directory, '.ci/pluxel/manifest.json')))
		) {
			const { assertArchiveCli } = createRequire(import.meta.url)(
				resolve(packageRoot, 'bin/source-pnpmfile.cjs'),
			) as { assertArchiveCli: (root: string, cliPath: string, consumer: string) => void }
			const caller = relative(directory, consumerRoot)
			const consumer = caller === '..' || caller.startsWith('..' + sep) ? root : consumerRoot
			assertArchiveCli(directory, resolve(packageRoot, 'bin/pluxel.mjs'), consumer)
			break
		}
		const bindingPath = resolve(directory, '.pluxel/development.json')
		if (existsSync(bindingPath)) {
			const binding = JSON.parse(await readFile(bindingPath, 'utf8')) as {
				source?: { kind?: unknown; root?: unknown }
			}
			if (binding.source?.kind === 'git' && isGitCli) {
				const current = await realpath(owningCheckout)
				if (binding.source.root !== current) {
					throw new Error(
						`[pluxel] Source mismatch: workspace ${directory} is bound to ${String(binding.source.root)}, CLI belongs to ${owningCheckout}`,
					)
				}
			}
			break
		}
		if (
			existsSync(resolve(directory, '.git')) ||
			existsSync(resolve(directory, 'pnpm-workspace.yaml'))
		) {
			break
		}
		const parent = dirname(directory)
		if (parent === directory) break
		directory = parent
	}

	if (!isGitCli) return

	const distCli = resolve(packageRoot, 'dist/cli.mjs')
	const distDoctor = resolve(packageRoot, 'dist/doctor.mjs')
	const stamp = resolve(packageRoot, 'dist/source-fingerprint')
	const { cliSourceFingerprint } = (await import(
		pathToFileURL(resolve(packageRoot, 'bin/build-state.mjs')).href
	)) as { cliSourceFingerprint: (root: string) => string }
	const ready =
		existsSync(distCli) &&
		existsSync(distDoctor) &&
		existsSync(stamp) &&
		(await readFile(stamp, 'utf8')) === cliSourceFingerprint(packageRoot)
	if (!ready) {
		throw new Error(
			`[pluxel] CLI build is ${existsSync(distCli) ? 'stale' : 'missing'} for Git checkout ${owningCheckout}.\nRun \`cd "${owningCheckout}" && vp run @pluxel/cli#compile\`, then retry.`,
		)
	}
}

/** Validate development workspace or source overlay setup in-process without spawning the CLI. */
export async function runDevelopmentDoctor(
	options: DevelopmentDoctorOptions,
): Promise<DevelopmentDoctorResult> {
	const root = resolve(options.root)
	const consumerRoot = resolve(options.consumerRoot ?? root)
	const packageRoot = locateCliPackageRoot(import.meta.url)
	await verifyLauncherPreflight(packageRoot, root, consumerRoot)

	if (options.mode === 'workspace') {
		const diagnostics = await diagnoseWorkspaceDoctor(root)
		if (diagnostics.errors.length > 0) throw new Error(diagnostics.errors.join('\n'))
		return { warnings: diagnostics.warnings }
	}

	if (isArchiveSourceMode()) {
		await archiveDoctor(root, () => {})
		return { warnings: [] }
	}

	const diagnostics = await diagnoseSourceDoctor({ root })
	if (diagnostics.errors.length > 0) throw new Error(diagnostics.errors.join('\n'))
	return { warnings: diagnostics.warnings }
}
