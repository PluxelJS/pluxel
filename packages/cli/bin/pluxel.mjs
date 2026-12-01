#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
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

// A bound Git workspace must not silently execute another checkout's CLI.
if (!process.argv.slice(2).some((arg) => ['--help', '-h', '--version', '-v'].includes(arg))) {
	const args = process.argv[2] === 'cmd' ? [] : process.argv.slice(2)
	const rootOption = args[0] === 'pncat' ? '--cwd' : '--root'
	let requestedRoot = startupCwd
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === '--') break
		if (args[index] !== rootOption && !args[index].startsWith(`${rootOption}=`)) continue
		if (args[index] === rootOption) {
			if (args[index + 1] && !args[index + 1].startsWith('-')) requestedRoot = args[++index]
		} else requestedRoot = args[index].slice(rootOption.length + 1)
	}
	let directory = resolve(requestedRoot)
	for (;;) {
		const bindingPath = resolve(directory, '.pluxel/development.json')
		if (existsSync(bindingPath)) {
			const binding = JSON.parse(await readFile(bindingPath, 'utf8'))
			if (
				binding.source?.kind === 'git' &&
				isGitCli &&
				binding.source.root !== (await realpath(owningCheckout))
			) {
				console.error(
					`[pluxel] Source mismatch: workspace ${directory} is bound to ${binding.source.root}, CLI belongs to ${owningCheckout}`,
				)
				process.exit(1)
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
	if (existsSync(distCli)) {
		if (isGitCli) {
			const { cliSourceFingerprint } = await import('./build-state.mjs')
			const fingerprintPath = resolve(__dirname, '../dist/source-fingerprint')
			const built = existsSync(fingerprintPath)
				? await readFile(fingerprintPath, 'utf8')
				: undefined
			if (built !== cliSourceFingerprint(resolve(__dirname, '..'))) {
				console.error(`[pluxel] CLI build is stale for Git checkout ${owningCheckout}.`)
				console.error(`Run \`cd "${owningCheckout}" && vp run @pluxel/cli#compile\`, then retry.`)
				process.exit(1)
			}
		}
		await import(pathToFileURL(distCli).href)
	} else {
		console.error('[pluxel] CLI build is missing.')
		console.error('Run `vp run @pluxel/cli#compile` before invoking the workspace CLI.')
		process.exit(1)
	}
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
