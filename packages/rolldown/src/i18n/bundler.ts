import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'pathe'
import type { Plugin } from 'rolldown'
import {
	compileParaglideForRolldown,
	isPluxelParaglideImport,
	PLUXEL_PARAGLIDE_OUTDIR,
	PLUXEL_PARAGLIDE_SETTINGS,
} from './paraglide'

const generatedDirectory = `/${PLUXEL_PARAGLIDE_OUTDIR}/`

export function paraglideImportPackageRoot(source: string, importer?: string): string | undefined {
	if (!isPluxelParaglideImport(source) || !importer) return undefined
	const file = importer.split(/[?#]/, 1)[0]!
	if (!isAbsolute(file)) return undefined
	let directory = dirname(file)
	while (true) {
		if (existsSync(resolve(directory, 'package.json'))) return directory
		const parent = dirname(directory)
		if (parent === directory) return undefined
		directory = parent
	}
}

export function isParaglideGeneratedFile(file: string): boolean {
	return file.replaceAll('\\', '/').includes(generatedDirectory)
}

export function paraglideGeneratedModule(file: string): { root: string; name: string } | undefined {
	const id = file.replaceAll('\\', '/')
	const index = id.lastIndexOf(generatedDirectory)
	if (index < 0 || !isAbsolute(id)) return undefined
	return {
		root: resolve(id.slice(0, index + 1)),
		name: id.slice(index + generatedDirectory.length),
	}
}

// Keep the package's imports map authoritative. Detect a deleted project even if an older output
// still exists, while leaving unrelated packages free to define their own #i18n imports.
export async function requireParaglideSettingsForImport(packageRoot: string): Promise<void> {
	const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8')) as {
		imports?: Record<string, unknown>
	}
	if (
		Object.entries(manifest.imports ?? {}).some(
			([name, target]) => isPluxelParaglideImport(name) && targetsGeneratedFiles(target),
		)
	) {
		throw new Error(`[pluxel:i18n] Missing ${resolve(packageRoot, PLUXEL_PARAGLIDE_SETTINGS)}`)
	}
}

function targetsGeneratedFiles(target: unknown): boolean {
	if (typeof target === 'string') return target.startsWith(`./${PLUXEL_PARAGLIDE_OUTDIR}/`)
	return !!target && typeof target === 'object' && Object.values(target).some(targetsGeneratedFiles)
}

export function paraglideBuildPlugin(root: string): Plugin {
	const prepared = new Map<string, ReturnType<typeof compileParaglideForRolldown>>()
	const prepare = (packageRoot: string) => {
		let result = prepared.get(packageRoot)
		if (!result) {
			result = compileParaglideForRolldown(packageRoot)
			prepared.set(packageRoot, result)
		}
		return result
	}
	async function generatedModule(file: string) {
		const entry = paraglideGeneratedModule(file)
		if (!entry) return undefined
		const build = await prepare(entry.root)
		if (!build || !Object.hasOwn(build.modules, entry.name)) return undefined
		return { code: build.modules[entry.name]!, watchFiles: build.project.watchFiles }
	}
	return {
		name: 'pluxel:paraglide',
		async buildStart() {
			prepared.clear()
			const build = await prepare(root)
			if (build) for (const file of build.project.watchFiles) this.addWatchFile(file)
		},
		resolveId: {
			order: 'pre',
			async handler(source, importer) {
				if (importer && source.startsWith('.') && isParaglideGeneratedFile(importer)) {
					const id = resolve(dirname(importer), source)
					if (await generatedModule(id)) return id
				}
				const packageRoot = paraglideImportPackageRoot(source, importer)
				if (packageRoot === undefined) return null
				const build = await prepare(packageRoot)
				if (build) {
					for (const file of build.project.watchFiles) this.addWatchFile(file)
				} else await requireParaglideSettingsForImport(packageRoot)
				return null
			},
		},
		load: {
			filter: { id: `**/${PLUXEL_PARAGLIDE_OUTDIR}/**/*.js` },
			async handler(id) {
				const module = await generatedModule(id)
				if (!module) return null
				for (const file of module.watchFiles) this.addWatchFile(file)
				return module.code
			},
		},
	}
}
