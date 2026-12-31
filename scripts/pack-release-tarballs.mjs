import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs as parseCliArgs } from 'node:util'
import { PREPACKED_MANIFEST_FILE, packLocalPackages } from './pack-local-packages.mjs'
import {
	isPublishablePackage,
	readRepositoryPackages,
	repositoryRoot,
} from './repository-packages.mjs'

function parseArgs(argv) {
	let values
	try {
		;({ values } = parseCliArgs({
			args: argv,
			options: {
				out: { type: 'string' },
				concurrency: { type: 'string', default: '4' },
			},
			allowPositionals: false,
		}))
	} catch (error) {
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}\nUsage: node scripts/pack-release-tarballs.mjs --out <dir> [--concurrency <n>]`,
			{ cause: error },
		)
	}
	const outDir = values.out
	const concurrency = Number.parseInt(values.concurrency ?? '', 10)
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
