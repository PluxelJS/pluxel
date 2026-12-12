import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const TEMPLATE_FRAMEWORK_MANIFESTS = [
	'../../packages/agent-sdk/package.json',
	'../../packages/core/package.json',
	'../../packages/rolldown/package.json',
	'../../packages/services/package.json',
	'../../packages/test/package.json',
]

// Content-based so moving a checkout or restoring a Vite+ artifact does not stale the build.
export function cliSourceFingerprint(packageRoot) {
	const hash = createHash('sha256')
	const add = (path) => {
		hash
			.update(path)
			.update('\0')
			.update(readFileSync(resolve(packageRoot, path)))
			.update('\0')
	}
	const walk = (directory) => {
		for (const entry of readdirSync(resolve(packageRoot, directory), { withFileTypes: true }).sort(
			(a, b) => a.name.localeCompare(b.name),
		)) {
			if (entry.name === 'node_modules') continue
			const path = `${directory}/${entry.name}`
			if (entry.isDirectory()) walk(path)
			else if (entry.isFile()) add(path)
		}
	}
	for (const directory of ['src', 'bin', 'scripts', 'templates', '../../vendor/pncat/src'])
		walk(directory)
	// Only the framework manifests consumed by templates/plugin/pnpm-workspace.yaml.
	for (const path of TEMPLATE_FRAMEWORK_MANIFESTS) {
		if (existsSync(resolve(packageRoot, path))) add(path)
	}
	for (const path of [
		'../../pnpm-workspace.yaml',
		'../../vendor/pncat/package.json',
		'../../tsconfig.cli-build.json',
		'../../tsconfig.json',
	])
		add(path)
	for (const path of ['package.json', 'tsdown.config.ts', 'vite.config.ts', 'tsconfig.json'])
		add(path)
	return hash.digest('hex')
}
