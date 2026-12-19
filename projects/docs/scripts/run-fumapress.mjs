import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MODES = new Map([
	['build', 'production'],
	['dev', 'development'],
])

const [command, ...extraArgs] = process.argv.slice(2)
const mode = command ? MODES.get(command) : undefined

if (!mode) {
	console.error(`Usage: node scripts/run-fumapress.mjs <${[...MODES.keys()].join('|')}> [...args]`)
	process.exit(1)
}

const docsRoot = fileURLToPath(new URL('..', import.meta.url))
const fumapressBin = join(
	docsRoot,
	'node_modules',
	'.bin',
	process.platform === 'win32' ? 'fumapress.cmd' : 'fumapress',
)

const child = spawn(fumapressBin, [command, ...extraArgs], {
	cwd: docsRoot,
	stdio: 'inherit',
	shell: process.platform === 'win32',
	env: {
		...process.env,
		DEBUG: '',
		DOCS_TWOSLASH_MODE: mode,
	},
})

process.on('SIGINT', () => {
	child.kill('SIGINT')
})

process.on('SIGTERM', () => {
	child.kill('SIGTERM')
})

child.on('error', (error) => {
	console.error(error)
	process.exit(1)
})

child.on('exit', (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal)
		return
	}
	process.exit(code ?? 1)
})
