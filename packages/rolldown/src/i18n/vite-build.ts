import { existsSync, realpathSync } from 'node:fs'
import { dirname, normalize, resolve } from 'pathe'
import type { HookHandler, Plugin, ResolvedConfig } from 'vite'
import { parseStandaloneWithLang } from '../rolldown/plugins/pluginUtils'
import {
	isParaglideGeneratedFile,
	paraglideGeneratedModule,
	paraglideImportPackageRoot,
	requireParaglideSettingsForImport,
} from './bundler'
import {
	createParaglideCatalogFs,
	PLUXEL_PARAGLIDE_SETTINGS,
	pluxelParaglideCompilerOptions,
	prepareParaglidePackage,
	type CompiledPluxelParaglideProject,
} from './paraglide'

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

/** Each Vite build environment discovers catalogs from the imports it actually resolves. */
export function paraglideViteBuildPlugin(root: string, config: ResolvedConfig): Plugin[] {
	const prepared = new Map<string, Promise<BuildSession | undefined>>()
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
		// The plugin includes its project path in diagnostics. Isolate config discovery when an
		// upstream config exists: Pluxel builds and declarations consume the same catalog options.
		const projectRoot = ['js', 'mjs', 'ts', 'cjs'].some((extension) =>
			existsSync(resolve(packageRoot, 'project.inlang', 'paraglide.config.' + extension)),
		)
			? directory
			: packageRoot
		const fs = createParaglideCatalogFs(catalog, projectRoot)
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
				project: resolve(projectRoot, 'project.inlang'),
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
		sessions.clear()
		modules.clear()
	}

	const routing: Plugin = {
		name: 'pluxel:paraglide-build',
		enforce: 'pre',
		async buildStart(options) {
			input = options
			prepared.clear()
			await prepare(this, root)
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

			const packageRoot = paraglideImportPackageRoot(source, importer)
			if (packageRoot) {
				if (!(await prepare(this, packageRoot)))
					await requireParaglideSettingsForImport(packageRoot)
			} else if (!isParaglideGeneratedFile(importer ?? '') && !isParaglideGeneratedFile(source)) {
				return null
			}
			// Resolve package.json imports, aliases and re-exports first. Only redirect Paraglide's
			// generated modules. The Pluxel index keeps its locale helper and its normal exports.
			const hit = await this.resolve(source, importer, { ...options, skipSelf: true })
			if (!hit || hit.external) return hit
			const generated = paraglideGeneratedModule(hit.id)
			if (!generated) return hit
			const session = await requireSession(this, generated.root)
			const target = resolve(session.output, generated.name)
			if (!session.files.has(target)) return hit
			return (
				(await resolveNative(this, session, target, importer, options)) ??
				this.resolve(target, importer, { ...options, skipSelf: true })
			)
		},
		async load(id) {
			const owner = modules.get(id)
			if (!owner) return null
			// A watch rebuild can reload a previously resolved ID without resolving the import again.
			const session = await requireSession(this, owner)
			for (const file of session.project.watchFiles) this.addWatchFile(file)
			const shared = session.files.get(id.slice(1))
			if (shared !== undefined) return shared
			for (const plugin of session.plugins) {
				const result = await handler(plugin.load)?.call(this, id)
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
		name: 'pluxel:paraglide-build-imports',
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
				// Route ordinary messages.js imports and package aliases by their resolved Vite ID.
				for (const node of parseStandaloneWithLang(code, id)?.body ?? []) {
					if (
						node.type !== 'ImportDeclaration' ||
						!/(?:^|\/)messages(?:\.js)?$/.test(node.source.value)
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
