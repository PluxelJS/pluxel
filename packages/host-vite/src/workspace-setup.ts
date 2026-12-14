import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isWorkspaceMember, safeReadManifest } from '@pluxel/rolldown/internal/workspace'

// The project CLI uses these boundaries for installed executable lookup.
const projectBoundaries = [
	'pnpm-workspace.yaml',
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb',
]

/** Ask the project CLI to validate setup before starting a real development host. */
export async function checkDevelopmentWorkspace(start: string): Promise<void> {
	let directory = resolve(start)
	let root: string | undefined
	let cliOwner: string | undefined
	let boundary: string | undefined
	let gitContainer: { directory: string; configuredRoot: string | undefined } | undefined
	for (;;) {
		const manifest = await safeReadManifest(directory)
		const configured =
			existsSync(resolve(directory, '.pluxel/development.json')) ||
			existsSync(resolve(directory, 'pluxel.sources.jsonc'))
		if (configured) root ??= directory
		const declaresCli =
			Object.hasOwn(manifest?.dependencies ?? {}, '@pluxel/cli') ||
			Object.hasOwn(manifest?.devDependencies ?? {}, '@pluxel/cli')
		if (declaresCli) cliOwner ??= directory
		const hasGitMarker = existsSync(resolve(directory, '.git'))
		if (
			projectBoundaries.some((marker) => existsSync(resolve(directory, marker))) ||
			(hasGitMarker && (manifest || configured || !cliOwner))
		) {
			boundary = directory
			break
		}
		if (hasGitMarker) gitContainer ??= { directory, configuredRoot: root }
		const parent = dirname(directory)
		if (parent === directory) break
		directory = parent
	}
	if (gitContainer) {
		// A Git checkout can contain packages owned by an enclosing pnpm workspace.
		const member =
			cliOwner && boundary && existsSync(resolve(boundary, 'pnpm-workspace.yaml'))
				? await isWorkspaceMember(boundary, cliOwner)
				: false
		if (!member) {
			boundary = gitContainer.directory
			root = gitContainer.configuredRoot
		}
	}
	if (!root && !cliOwner) return
	// A CLI dependency selects an executable; only a configured root or project boundary
	// selects doctor inputs. A standalone declaration still requires its own valid setup.
	root ??= boundary ?? cliOwner!
	const owner = cliOwner ?? root
	let installationRoot = root
	let cli: string | undefined
	for (let installed = owner; ; installed = dirname(installed)) {
		const candidate = resolve(installed, 'node_modules/@pluxel/cli/package.json')
		if (existsSync(candidate)) {
			cli = candidate
			installationRoot = installed
			break
		}
		if (installed === (boundary ?? owner)) break
	}
	if (!cli)
		throw new Error(
			`Pluxel development setup missing at ${root}. Git users: run the upstream CLI's source install --root ${root}; npm users: install dependencies then run pluxel workspace setup.`,
		)
	const statePath = resolve(root, '.pluxel/development.json')
	const source = existsSync(statePath)
		? JSON.parse(readFileSync(statePath, 'utf8')).source
		: undefined
	const command =
		source?.kind === 'git' || existsSync(resolve(root, 'pluxel.sources.jsonc'))
			? 'source'
			: 'workspace'
	const cliDir = dirname(cli)
	const cliManifest = JSON.parse(readFileSync(cli, 'utf8')) as {
		exports?: Record<string, string | { default?: string; import?: string }>
	}
	const doctorExport = cliManifest.exports?.['./internal/doctor']
	const doctorRelative =
		typeof doctorExport === 'string'
			? doctorExport
			: (doctorExport?.import ?? doctorExport?.default)
	if (!doctorRelative) {
		throw new Error(
			`Installed @pluxel/cli at ${cliDir} does not export ./internal/doctor. Rebuild or upgrade @pluxel/cli before starting.`,
		)
	}
	const doctorEntry = resolve(cliDir, doctorRelative)
	if (!existsSync(doctorEntry)) {
		throw new Error(
			`Pluxel CLI build is missing at ${doctorEntry}. Run \`vp run @pluxel/cli#compile\` or reinstall dependencies.`,
		)
	}
	try {
		const { runDevelopmentDoctor } = (await import(pathToFileURL(doctorEntry).href)) as {
			runDevelopmentDoctor: (options: {
				root: string
				mode: 'workspace' | 'source'
				consumerRoot: string
			}) => Promise<unknown>
		}
		await runDevelopmentDoctor({ root, mode: command, consumerRoot: installationRoot })
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(`Pluxel development setup check failed at ${root}:\n${message}`, {
			cause: error,
		})
	}
}
