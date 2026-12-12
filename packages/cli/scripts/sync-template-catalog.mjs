import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tsImport } from 'tsx/esm/api'
import { parse } from 'yaml'
import { dependencyPolicy } from './dependency-policy.mjs'

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

/** Collect workspace package names explicitly referenced by a template's pnpm-workspace.yaml. */
function collectTemplatePackageNames(workspaceSource) {
	const workspace = parse(workspaceSource)
	const names = new Set()
	for (const entries of [workspace?.catalog, ...Object.values(workspace?.catalogs ?? {})]) {
		if (!entries || typeof entries !== 'object') continue
		for (const name of Object.keys(entries)) names.add(name)
	}
	return names
}

/** Resolve only the referenced packages/* manifests without scanning plugins/** or projects/*. */
async function resolveTemplateWorkspaceVersions(names) {
	const versions = {}
	for (const name of names) {
		const dir = name.startsWith('@pluxel/') ? name.slice('@pluxel/'.length) : name
		if (dir.includes('/') || dir.includes('..')) continue
		const raw = await readFile(
			resolve(repositoryRoot, 'packages', dir, 'package.json'),
			'utf8',
		).catch(() => undefined)
		if (raw === undefined) continue
		const manifest = JSON.parse(raw)
		if (manifest.name === name && !manifest.private && typeof manifest.version === 'string') {
			versions[name] = `^${manifest.version}`
		}
	}
	return versions
}

/** Build-only: synchronize copied product assets, never the source templates. */
export async function syncTemplateCatalog(root) {
	const { applyCatalogSync, planCatalogSync } = await tsImport(
		'@pluxel-internal/pncat/sync',
		import.meta.url,
	)
	const [rootWorkspace, templateWorkspace] = await Promise.all([
		readFile(resolve(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8'),
		readFile(resolve(root, 'pnpm-workspace.yaml'), 'utf8'),
	])
	const versions = {
		...dependencyPolicy(rootWorkspace),
		...(await resolveTemplateWorkspaceVersions(collectTemplatePackageNames(templateWorkspace))),
	}
	const plan = await planCatalogSync({
		root,
		versions,
		configModule: createRequire(import.meta.url).resolve('@pluxel-internal/pncat'),
		preservePeerRanges: false,
	})
	if (plan.conflicts.length > 0) throw new Error(plan.conflicts.join('\n'))
	await applyCatalogSync(plan)
}
