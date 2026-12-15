import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { PREPACKED_MANIFEST_FILE, packLocalPackages } from './pack-local-packages.mjs'
import {
	isPublishablePackage,
	readRepositoryPackages,
	repositoryRoot,
} from './repository-packages.mjs'

function parseArgs(argv) {
	let outDir
	let concurrency = 4
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]
		if (arg === '--out') {
			outDir = argv[++index]
		} else if (arg.startsWith('--out=')) {
			outDir = arg.slice('--out='.length)
		} else if (arg === '--concurrency') {
			concurrency = Number.parseInt(argv[++index] ?? '', 10)
		} else if (arg.startsWith('--concurrency=')) {
			concurrency = Number.parseInt(arg.slice('--concurrency='.length), 10)
		} else {
			throw new Error(
				`Unknown argument: ${arg}\nUsage: node scripts/pack-release-tarballs.mjs --out <dir> [--concurrency <n>]`,
			)
		}
	}
	if (!outDir || outDir.trim() === '') {
		throw new Error(
			'Missing required --out <dir> argument.\nUsage: node scripts/pack-release-tarballs.mjs --out <dir> [--concurrency <n>]',
		)
	}
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error(`Invalid --concurrency value: ${concurrency}`)
	}
	return { outDir: resolve(outDir), concurrency }
}

const { outDir, concurrency } = parseArgs(process.argv.slice(2))
const startedAt = performance.now()
const repositoryPackages = await readRepositoryPackages(repositoryRoot)
const publishableFrameworkNames = repositoryPackages
	.filter((pkg) => pkg.kind === 'package' && isPublishablePackage(pkg))
	.map((pkg) => pkg.manifest.name)
	.sort()

if (publishableFrameworkNames.length === 0) {
	throw new Error('No publishable framework packages found in repository.')
}

await mkdir(outDir, { recursive: true })
const packed = await packLocalPackages(publishableFrameworkNames, {
	outDir,
	includeClosure: true,
	concurrency,
	usePrepacked: false,
})

const packages = Object.fromEntries(
	packed
		.slice()
		.sort((left, right) => left.name.localeCompare(right.name))
		.map((entry) => [entry.name, basename(entry.tarball)]),
)

const manifestPath = join(outDir, PREPACKED_MANIFEST_FILE)
await writeFile(manifestPath, `${JSON.stringify({ version: 1, packages }, null, 2)}\n`)

const elapsedMs = Math.round(performance.now() - startedAt)
console.log(
	`Packed ${packed.length} release tarballs into ${outDir} (${PREPACKED_MANIFEST_FILE}) in ${elapsedMs}ms`,
)
