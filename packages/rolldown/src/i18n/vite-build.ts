import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, normalize, resolve } from 'pathe'
import type { HookHandler, Plugin, ResolvedConfig } from 'vite'
import { parseStandaloneWithLang } from '../compiler/ast'
import {
	createParaglideCatalogFs,
	ensureParaglideForImport,
	PLUXEL_PARAGLIDE_OUTDIR,
	PLUXEL_PARAGLIDE_SETTINGS,
	pluxelParaglideCompilerOptions,
	prepareParaglidePackage,
	type CompiledPluxelParaglideProject,
} from './compiler'

type BuildStart = HookHandler<NonNullable<Plugin['buildStart']>>
type BuildContext = ThisParameterType<BuildStart>
type BuildSession = {
	project: CompiledPluxelParaglideProject
	output: string
	plugins: Plugin[]
	files: Map<string, string>
}

function handler<T>(hook: T | { handler: T } | undefined): T | undefined {
	return hook && typeof hook === 'object' && 'handler' in hook
		? hook.handler
		: (hook as T | undefined)
}

// Workbench can relocate a renderer into a different package, retaining the original physical
// message entry. The target still has the standard layout and owning package contract.
function generatedMessageRoot(source: string, importer: string | undefined): string | undefined {
	if (!source.startsWith('.') || !importer || !isAbsolute(importer)) return undefined
	const file = resolve(dirname(importer), source)
	if (file.endsWith(`/${PLUXEL_PARAGLIDE_OUTDIR}/messages.js`)) return resolve(file, '../../..')
	return undefined
}

/** Each Vite build environment discovers catalogs from the imports it actually resolves. */
export function i18nViteBuildPlugins(root: string, config: ResolvedConfig): Plugin[] {
	const prepared = new Map<string, Promise<BuildSession | undefined>>()
	const cache = new Map<string, Promise<CompiledPluxelParaglideProject | undefined>>()
	const sessions = new Map<string, BuildSession>()
	const modules = new Map<string, string>()
	let input: Parameters<BuildStart>[0]

	async function configure(context: BuildContext, packageRoot: string) {
		const snapshot = await prepareParaglidePackage(packageRoot)
		const previous = sessions.get(packageRoot)
		if (!snapshot) {
			if (previous) {
				await closeSession(context, previous)
				sessions.delete(packageRoot)
			}
			return undefined
		}
		const { project, catalog } = snapshot
		for (const file of project.watchFiles) context.addWatchFile(file)
		if (previous?.project.fingerprint === project.fingerprint) return previous
		const directory = resolve(packageRoot, '.pluxel/i18n-vite')
		const fs = createParaglideCatalogFs(catalog, packageRoot)
		const { paraglideVitePlugin } = await import('@inlang/paraglide-js')
		const output = resolve(directory, 'output')
		// Keep the upstream virtual IDs stable across builds while concurrent environments own
		// independent files. The compiler publishes a fresh output, only its shared JS enters Vite.
		const files = new Map<string, string>()
		const compilerFs = {
			...fs,
			promises: {
				...fs.promises,
				mkdir: async () => {},
				writeFile: async (target: string, content: string | Uint8Array) => {
					const id = normalize(target)
					if (id.startsWith(output + '/') && id.endsWith('.js'))
						files.set(id, Buffer.from(content).toString('utf8'))
				},
				stat: async (target: string) => {
					if (normalize(target) === output)
						throw Object.assign(new Error('New compiler output'), { code: 'ENOENT' })
					return fs.promises.stat(target)
				},
			},
		}
		const plugins = [
			paraglideVitePlugin({
				...pluxelParaglideCompilerOptions,
				project: resolve(packageRoot, 'project.inlang'),
				outdir: output,
				fs: compilerFs,
			}),
		].flat()
		// Watch the authored snapshot. The upstream plugin sees a private, immutable inlang project.
		const compilerContext: BuildContext = Object.create(context, {
			addWatchFile: { value: () => {} },
		})
		for (const plugin of plugins) {
			await handler(plugin.config)?.call(context, config.inlineConfig, {
				command: config.command,
				mode: config.mode,
			})
			await handler(plugin.configResolved)?.call(context, config)
			await handler(plugin.buildStart)?.call(compilerContext, input)
		}
		const session = { project, output, plugins, files }
		// Embedded builds can run inside a development process, where an upstream compilation error
		// is reported without throwing. Only a successful publication installs its virtual transport.
		const entry = await resolveNative(context, session, resolve(output, 'messages.js'), undefined, {
			isEntry: false,
			kind: 'import-statement',
			attributes: {},
			importerRawId: undefined,
			importerAttributes: {},
			importerPhase: 'evaluation',
		})
		if (!entry) throw new Error(`[pluxel:i18n] No Vite message output for ${project.settingsPath}`)
		if (previous) await closeSession(context, previous)
		sessions.set(packageRoot, session)
		return session
	}

	function prepare(context: BuildContext, packageRoot: string) {
		let pending = prepared.get(packageRoot)
		if (!pending) {
			const canonical = normalize(realpathSync.native(packageRoot))
			pending = prepared.get(canonical) ?? configure(context, canonical)
			prepared.set(canonical, pending)
			prepared.set(packageRoot, pending)
		}
		return pending
	}

	async function requireSession(context: BuildContext, packageRoot: string) {
		const session = await prepare(context, packageRoot)
		if (session) return session
		const settings = resolve(packageRoot, PLUXEL_PARAGLIDE_SETTINGS)
		context.addWatchFile(settings)
		throw new Error(`[pluxel:i18n] Missing ${settings}`)
	}

	async function resolveNative(
		context: BuildContext,
		session: BuildSession,
		...args: Parameters<HookHandler<NonNullable<Plugin['resolveId']>>>
	) {
		for (const plugin of session.plugins) {
			const result = await handler(plugin.resolveId)?.call(context, ...args)
			if (!result) continue
			const id = typeof result === 'string' ? result : result.id
			modules.set(id, session.project.packageRoot)
			return result
		}
		return null
	}

	async function closeSession(context: BuildContext, session: BuildSession) {
		for (const plugin of session.plugins) await handler(plugin.closeBundle)?.call(context)
	}

	async function dispose(context: BuildContext) {
		await Promise.allSettled(prepared.values())
		for (const session of sessions.values()) await closeSession(context, session)
		prepared.clear()
		cache.clear()
		sessions.clear()
		modules.clear()
	}

	const routing: Plugin = {
		name: 'pluxel:i18n-build',
		enforce: 'pre',
		async buildStart(options) {
			input = options
			prepared.clear()
			cache.clear()
			const session = await prepare(this, root)
			if (session) cache.set(session.project.packageRoot, Promise.resolve(session.project))
		},
		async resolveId(source, importer, options) {
			const packageOwner = importer && modules.get(importer)
			const owner = packageOwner && sessions.get(packageOwner)
			if (owner) {
				const result = await resolveNative(this, owner, source, importer, options)
				if (result) return result
			}
			if (source.startsWith('virtual:') || source.startsWith('\0')) {
				for (const session of sessions.values()) {
					const result = await resolveNative(this, session, source, importer, options)
					if (result) return result
				}
				return null
			}

			const project = await ensureParaglideForImport(source, importer, { cache })
			const packageRoot =
				source === '#i18n/messages' ? project?.packageRoot : generatedMessageRoot(source, importer)
			if (!packageRoot) return null
			const session = await requireSession(this, packageRoot)
			return resolveNative(this, session, resolve(session.output, 'messages.js'), importer, options)
		},
		async load(id, options) {
			const owner = modules.get(id)
			if (!owner) return null
			// A watch rebuild can reload a previously resolved ID without resolving the import again.
			const session = await requireSession(this, owner)
			for (const file of session.project.watchFiles) this.addWatchFile(file)
			const shared = session.files.get(id.slice(1))
			if (shared !== undefined) return shared
			for (const plugin of session.plugins) {
				const result = await handler(plugin.load)?.call(this, id, options)
				if (result != null) return result
			}
			return null
		},
		async closeBundle() {
			if (!this.meta.watchMode) await dispose(this)
		},
		async closeWatcher() {
			await dispose(this)
		},
	}
	const imports: Plugin = {
		name: 'pluxel:i18n-build-imports',
		resolveId(source, importer) {
			const id =
				source.startsWith('.') && importer?.startsWith('\0')
					? resolve(dirname(importer.slice(1)), source)
					: source
			for (const session of sessions.values()) {
				if (session.files.has(id)) {
					const virtualId = '\0' + id
					modules.set(virtualId, session.project.packageRoot)
					return virtualId
				}
			}
			return null
		},
		transform: {
			order: 'post',
			async handler(code, id, options) {
				if (!code.includes('messages') || id.startsWith('\0') || id.includes('/node_modules/'))
					return null
				for (const node of parseStandaloneWithLang(code, id)?.body ?? []) {
					if (
						node.type !== 'ImportDeclaration' ||
						(node.source.value !== '#i18n/messages' && !generatedMessageRoot(node.source.value, id))
					)
						continue
					const hit = await this.resolve(node.source.value, id, { skipSelf: true })
					const owner = hit && modules.get(hit.id)
					const session = owner && sessions.get(owner)
					if (!session) continue
					for (const plugin of session.plugins) {
						const result = await handler(plugin.transform)?.call(this, code, id, options)
						if (result != null) return result
					}
				}
				return null
			},
		},
	}
	return [routing, imports]
}
