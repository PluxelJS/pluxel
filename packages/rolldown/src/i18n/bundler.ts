import { dirname, isAbsolute, resolve } from 'pathe'
import type { Plugin } from 'rolldown'
import {
	compileParaglideForRolldown,
	ensureParaglideForImport,
	PLUXEL_PARAGLIDE_OUTDIR,
	type CompiledPluxelParaglideProject,
} from './paraglide'

const generatedDirectory = `/${PLUXEL_PARAGLIDE_OUTDIR}/`

export function isParaglideGeneratedFile(file: string): boolean {
	return file.replaceAll('\\', '/').includes(generatedDirectory)
}

function paraglideGeneratedModule(file: string): { root: string; name: string } | undefined {
	const id = file.replaceAll('\\', '/')
	const index = id.lastIndexOf(generatedDirectory)
	if (index < 0 || !isAbsolute(id)) return undefined
	return {
		root: resolve(id.slice(0, index + 1)),
		name: id.slice(index + generatedDirectory.length),
	}
}

export function paraglideBuildPlugin(root: string): Plugin {
	const prepared = new Map<string, ReturnType<typeof compileParaglideForRolldown>>()
	const cache = new Map<string, Promise<CompiledPluxelParaglideProject | undefined>>()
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
			cache.clear()
			const build = await prepare(root)
			if (build) {
				cache.set(build.project.packageRoot, Promise.resolve(build.project))
				for (const file of build.project.watchFiles) this.addWatchFile(file)
			}
		},
		resolveId: {
			order: 'pre',
			async handler(source, importer) {
				if (importer && source.startsWith('.') && isParaglideGeneratedFile(importer)) {
					const id = resolve(dirname(importer), source)
					if (await generatedModule(id)) return id
				}
				const project = await ensureParaglideForImport(source, importer, { cache })
				if (project) for (const file of project.watchFiles) this.addWatchFile(file)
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
