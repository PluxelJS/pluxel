#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const distCli = resolve(__dirname, '../dist/cli.mjs')
const startupCwd = process.cwd()
const startupCwdSymbol = Symbol.for('pluxel.cli.startupCwd')
const directModeSymbol = Symbol.for('pluxel.cli.direct')
const PROJECT_BOUNDARY_MARKERS = [
	'.git',
	'pnpm-workspace.yaml',
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock',
	'bun.lock',
	'bun.lockb',
]

globalThis[startupCwdSymbol] ??= startupCwd

const owningCheckout = resolve(__dirname, '../../..')
const isGitCli =
	existsSync(resolve(owningCheckout, '.git')) &&
	existsSync(resolve(owningCheckout, 'pnpm-workspace.yaml')) &&
	existsSync(resolve(__dirname, '../src/cli.ts'))

let rebuildForCommit = false
const rawCliArgs = process.argv.slice(2)
const cliArgSeparator = rawCliArgs.indexOf('--')
const cliArgsBeforeSeparator =
	cliArgSeparator === -1 ? rawCliArgs : rawCliArgs.slice(0, cliArgSeparator)
const isHelpOrVersion = cliArgsBeforeSeparator.some((arg) =>
	['--help', '-h', '--version', '-v'].includes(arg),
)

if (!isHelpOrVersion) {
	const raw = process.argv[2] === 'cmd' ? [] : rawCliArgs
	const separator = raw.indexOf('--')
	const args = separator === -1 ? raw : raw.slice(0, separator)
	const rootOption = args[0] === 'pncat' ? '--cwd' : '--root'
	const target = resolve(startupCwd, optionValue(args, rootOption) ?? '.')
	let directory = target
	for (;;) {
		if (
			process.env.PLUXEL_SOURCE_MODE === 'archive' &&
			(existsSync(resolve(directory, 'pluxel.sources.jsonc')) ||
				existsSync(resolve(directory, '.ci/pluxel/manifest.json')))
		) {
			const { assertArchiveCli } = createRequire(import.meta.url)('./source-pnpmfile.cjs')
			const caller = relative(directory, startupCwd)
			const consumer = caller === '..' || caller.startsWith('..' + sep) ? target : startupCwd
			assertArchiveCli(directory, fileURLToPath(import.meta.url), consumer)
			break
		}
		const bindingPath = resolve(directory, '.pluxel/development.json')
		if (existsSync(bindingPath)) {
			const binding = JSON.parse(await readFile(bindingPath, 'utf8'))
			if (binding.source?.kind === 'git' && isGitCli) {
				const current = await realpath(owningCheckout)
				if (binding.source.root !== current) {
					const checkout =
						args[0] === 'source' && args[1] === 'install' && optionValue(args, '--checkout')
					if (!checkout || (await realpath(resolve(startupCwd, checkout))) !== current) {
						console.error(
							`[pluxel] Source mismatch: workspace ${directory} is bound to ${binding.source.root}, CLI belongs to ${owningCheckout}`,
						)
						process.exit(1)
					}
				} else {
					rebuildForCommit = binding.complete && args[0] === 'source' && args[1] === 'commit'
				}
			}
			break
		}
		if (
			existsSync(resolve(directory, '.git')) ||
			existsSync(resolve(directory, 'pnpm-workspace.yaml'))
		)
			break
		const parent = dirname(directory)
		if (parent === directory) break
		directory = parent
	}
}

function optionValue(args, option) {
	let value
	for (let index = 0; index < args.length; index++) {
		if (args[index] === option && args[index + 1] && !args[index + 1].startsWith('-'))
			value = args[++index]
		else if (args[index].startsWith(option + '=')) value = args[index].slice(option.length + 1)
	}
	return value
}

if (!isGitCli && !globalThis[directModeSymbol] && !isSourceCommand(process.argv.slice(2))) {
	const delegated = await delegateToProjectLocalCli(startupCwd)
	if (delegated) {
		await import(pathToFileURL(delegated).href)
	} else {
		await runCurrentCli()
	}
} else {
	await runCurrentCli()
}

async function runCurrentCli() {
	if (isGitCli && !(isHelpOrVersion && existsSync(distCli))) {
		const { cliSourceFingerprint } = await import('./build-state.mjs')
		const packageRoot = resolve(__dirname, '..')
		const stamp = resolve(packageRoot, 'dist/source-fingerprint')
		const ready = async () =>
			existsSync(distCli) &&
			existsSync(stamp) &&
			(await readFile(stamp, 'utf8')) === cliSourceFingerprint(packageRoot)
		let current = await ready()
		if (!current && rebuildForCommit) {
			const { acquireSourceOperationLocks } = await import('../src/source/operation-lock.ts')
			const release = await acquireSourceOperationLocks([owningCheckout], 'build', console.log)
			try {
				if (!(await ready())) {
					const vpPackage = resolve(owningCheckout, 'node_modules/vite-plus')
					const { bin } = JSON.parse(await readFile(resolve(vpPackage, 'package.json'), 'utf8'))
					execFileSync(
						process.execPath,
						[resolve(vpPackage, bin.vp), 'run', '@pluxel/cli#compile'],
						{
							cwd: owningCheckout,
							stdio: 'inherit',
							env: { ...process.env, PNPM_CONFIG_WORKSPACE_DIR: owningCheckout },
						},
					)
				}
			} finally {
				release()
			}
			current = await ready()
		}
		if (!current) {
			console.error(
				`[pluxel] CLI build is ${existsSync(distCli) ? 'stale' : 'missing'} for Git checkout ${owningCheckout}.`,
			)
			console.error(`Run \`cd "${owningCheckout}" && vp run @pluxel/cli#compile\`, then retry.`)
			process.exit(1)
		}
	}
	if (!existsSync(distCli)) {
		console.error('[pluxel] CLI build is missing.')
		console.error('Run `vp run @pluxel/cli#compile` before invoking the workspace CLI.')
		process.exit(1)
	}
	await import(pathToFileURL(distCli).href)
}

async function delegateToProjectLocalCli(cwd) {
	const projectManifest = await findNearestCliDeclaration(cwd)
	if (!projectManifest) return undefined

	const currentExecutable = await realpath(fileURLToPath(import.meta.url))
	const localExecutable = await resolveDeclaredCliBin(projectManifest)
	if (!localExecutable) {
		console.error(`[pluxel] ${projectManifest.path} declares @pluxel/cli, but it is not installed.`)
		console.error('Run `vp install` before invoking `pluxel`.')
		process.exit(1)
	}
	let localRealpath
	try {
		localRealpath = await realpath(localExecutable)
	} catch {
		console.error(`[pluxel] Resolved project-local @pluxel/cli bin, but it is missing.`)
		console.error(`Expected executable: ${localExecutable}`)
		process.exit(1)
	}
	if (localRealpath === currentExecutable) return undefined
	process.argv[1] = localExecutable
	return localExecutable
}

async function findNearestCliDeclaration(startDir) {
	let dir = resolve(startDir)
	while (true) {
		const manifestPath = resolve(dir, 'package.json')
		try {
			const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
			if (declaresLocalCli(manifest)) return { dir, path: manifestPath }
		} catch (error) {
			if (!isNotFound(error)) throw error
		}

		const parent = dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
}

function declaresLocalCli(manifest) {
	return Boolean(
		manifest &&
		typeof manifest === 'object' &&
		(hasOwn(manifest.dependencies, '@pluxel/cli') ||
			hasOwn(manifest.devDependencies, '@pluxel/cli')),
	)
}

async function resolveDeclaredCliBin(projectManifest) {
	const cliManifestPath = findInstalledCliManifest(projectManifest.dir)
	if (!cliManifestPath) return undefined

	const cliManifestRoot = dirname(cliManifestPath)
	const cliManifest = JSON.parse(await readFile(cliManifestPath, 'utf8'))
	const bin =
		typeof cliManifest.bin === 'string'
			? cliManifest.bin
			: cliManifest.bin && typeof cliManifest.bin === 'object'
				? cliManifest.bin.pluxel
				: undefined
	if (!bin) {
		console.error(`[pluxel] Resolved @pluxel/cli at ${cliManifestPath}, but it has no pluxel bin.`)
		process.exit(1)
	}
	return resolve(cliManifestRoot, bin)
}

function findInstalledCliManifest(startDir) {
	const boundary = findProjectBoundary(startDir)
	let dir = startDir
	while (true) {
		const manifestPath = resolve(dir, 'node_modules/@pluxel/cli/package.json')
		if (existsSync(manifestPath)) return manifestPath
		if (dir === boundary) return undefined
		const parent = dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
}

function findProjectBoundary(startDir) {
	let dir = startDir
	while (true) {
		if (PROJECT_BOUNDARY_MARKERS.some((marker) => existsSync(resolve(dir, marker)))) return dir
		const parent = dirname(dir)
		if (parent === dir) return startDir
		dir = parent
	}
}

function isSourceCommand(args) {
	return args[0] === 'source'
}

function hasOwn(value, key) {
	return Boolean(value && typeof value === 'object' && Object.hasOwn(value, key))
}

function isNotFound(error) {
	return (
		error &&
		typeof error === 'object' &&
		'code' in error &&
		(error.code === 'ENOENT' || error.code === 'MODULE_NOT_FOUND')
	)
}
