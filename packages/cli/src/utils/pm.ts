import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'pathe'
import { CLI_DEFAULTS } from '../config'

export type PM = 'pnpm' | 'npm' | 'yarn' | 'bun'

const LOCKFILES: ReadonlyArray<readonly [string, PM]> = [
	['pnpm-lock.yaml', 'pnpm'],
	['yarn.lock', 'yarn'],
	['package-lock.json', 'npm'],
	['bun.lock', 'bun'],
	['bun.lockb', 'bun'],
]

export async function detectPm(
	root: string,
	fallback: PM = CLI_DEFAULTS.packageManager.fallback,
): Promise<PM> {
	const userAgent = parseUserAgent(process.env.npm_config_user_agent)
	if (userAgent) return userAgent

	let dir = resolve(root)
	while (true) {
		for (const [lockfile, pm] of LOCKFILES) {
			if (existsSync(resolve(dir, lockfile))) return pm
		}
		const fromManifest = await readManifestPm(resolve(dir, 'package.json'))
		if (fromManifest) return fromManifest
		const parent = dirname(dir)
		if (parent === dir) break
		dir = parent
	}

	return fallback
}

export async function installDependencies(cwd: string, pm?: PM): Promise<void> {
	const env = { ...process.env }
	if (pm) {
		const manifest = JSON.parse(await readFile(resolve(cwd, 'package.json'), 'utf8')) as {
			packageManager?: unknown
		}
		const declared = manifest.packageManager
		env.VP_PACKAGE_MANAGER =
			typeof declared === 'string' && declared.startsWith(`${pm}@`) ? declared : `${pm}@latest`
	}
	return new Promise<void>((resolvePromise, reject) => {
		const child = spawn('vp', ['install'], {
			stdio: 'inherit',
			cwd,
			env,
			shell: process.platform === 'win32',
		})
		child.once('error', reject)
		child.once('exit', (code) => {
			if (code === 0) resolvePromise()
			else reject(new Error(`vp install failed in ${cwd} (${code})`))
		})
	})
}

function normalizePm(value: unknown): PM | undefined {
	return value === 'pnpm' || value === 'npm' || value === 'yarn' || value === 'bun'
		? value
		: undefined
}

function parseUserAgent(userAgent: string | undefined): PM | undefined {
	if (!userAgent) return undefined
	const spec = userAgent.split(' ', 1)[0]
	const slash = spec.lastIndexOf('/')
	return normalizePm(slash > 0 ? spec.slice(0, slash) : spec)
}

async function readManifestPm(manifestPath: string): Promise<PM | undefined> {
	try {
		const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
			packageManager?: unknown
			devEngines?: { packageManager?: { name?: unknown } }
		}
		if (typeof manifest.packageManager === 'string') {
			const at = manifest.packageManager.indexOf('@')
			const pm = normalizePm(
				at > 0 ? manifest.packageManager.slice(0, at) : manifest.packageManager,
			)
			if (pm) return pm
		}
		return normalizePm(manifest.devEngines?.packageManager?.name)
	} catch {
		return undefined
	}
}
