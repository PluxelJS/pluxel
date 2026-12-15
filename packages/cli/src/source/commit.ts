import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeArchiveLock, type ArchivePackage } from './archive'
import { readDevelopmentCheckouts } from '../workspace/setup'
import { buildSourceTargets } from './execution'
import { acquireSourceOperationLocks } from './operation-lock'
import { createSourceWorkspacePlan, verifySourceSingletons } from './plan'
import {
	commitApplication,
	materializeCommitIndex,
	publishCommitArchive,
	readCandidateManifest,
	readCommitIndex,
	stageApplication,
} from './commit-index'
import { assertSourceRevisions, exportSourcePackage, readSourceRevisions } from './commit-packages'

export async function commitSourceWorkspace(options: {
	root: string
	registryPath: string
	message: string
	all?: boolean
	log: (...args: unknown[]) => void
}) {
	const { registryPath, message, log } = options
	if (!message.trim()) throw new Error('Source commit requires a nonempty Git commit message.')
	const root = realpathSync(options.root)
	if (options.all) stageApplication(root)
	const index = readCommitIndex(root)
	const candidate = mkdtempSync(join(tmpdir(), 'pluxel-source-commit-'))
	try {
		const materializeLocalInput = materializeCommitIndex(root, index, candidate)
		const previous = readCandidateManifest(candidate)
		const requested = readDevelopmentCheckouts(root, true)
		if (!requested)
			throw new Error('Application binding is incomplete. Run pluxel source install and retry.')
		const roots = new Set([root, ...Object.values(requested).filter((path) => existsSync(path))])
		let tree: string
		const release = await acquireSourceOperationLocks([...roots], 'commit', log)
		try {
			const bindings = readDevelopmentCheckouts(root, true)
			if (!bindings)
				throw new Error('Application binding is incomplete. Run pluxel source install and retry.')
			const plan = await createSourceWorkspacePlan({ root, registryPath, consumerRoot: candidate })
			for (const [repository, path] of Object.entries(plan.bindings))
				if (bindings[repository] !== path || !roots.has(path))
					throw new Error(
						`Application source binding changed or is missing: ${repository}. Run pluxel source install and retry.`,
					)
			const before = await readSourceRevisions(plan)
			verifySourceSingletons(plan)
			await buildSourceTargets({ plan, log })
			const packages: ArchivePackage[] = []
			const directory = join(candidate, '.ci/pluxel')
			mkdirSync(directory, { recursive: true })
			for (const owner of plan.checkouts) {
				for (const pkg of plan.selectedByRepository.get(owner.repository) ?? []) {
					packages.push(
						exportSourcePackage(
							pkg,
							owner,
							before,
							directory,
							previous?.packages.find((p) => p.name === pkg.name),
							log,
						),
					)
				}
			}
			packages.sort((a, b) => a.name.localeCompare(b.name))
			const singletons = Object.fromEntries(
				plan.singletons.map((name) => {
					const path = plan.overrides[name].slice('link:'.length)
					const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
					if (manifest.name !== name || typeof manifest.version !== 'string')
						throw new Error(`Invalid installed singleton manifest: ${path}`)
					return [name, manifest.version]
				}),
			)
			const manifest = await writeArchiveLock(
				candidate,
				packages,
				singletons,
				materializeLocalInput,
			)
			assertSourceRevisions(before)
			tree = publishCommitArchive(root, candidate, index, previous, manifest)
			const old = new Map(previous?.packages.map((pkg) => [pkg.name, pkg]))
			for (const pkg of packages) {
				const prior = old.get(pkg.name)
				if (!prior || prior.sha256 !== pkg.sha256 || prior.commit !== pkg.commit)
					log(
						`  ${pkg.name}@${pkg.version}: ${prior?.commit ?? '(new)'} → ${pkg.commit}  ${pkg.sha256}`,
					)
				old.delete(pkg.name)
			}
			for (const pkg of old.values()) log(`  removed ${pkg.name}@${pkg.version}`)
		} finally {
			release()
		}
		commitApplication(root, tree, message, log)
	} finally {
		rmSync(candidate, { recursive: true, force: true })
	}
}
