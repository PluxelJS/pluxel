import { pluginDefinitionIndexKey } from '@pluxel/core'
import { installPluxelViteUrlPrinter } from '@pluxel/host-vite/internal'
import { resolveHostEnv } from '@pluxel/host/environment'
import { workbenchShellMount } from './shell/mount'
import type { Plugin } from 'vite'
import type {
	HostVitePluginApi,
	HostViteCatalog,
	HostViteCandidate,
	HostViteBatch,
} from '@pluxel/host-vite'
import { WorkbenchHost } from './server'
import { readWorkbenchBackend } from './services/workbench'
import { readLoadedWorkbenchArtifacts } from './services/workbench/loaded-artifacts'
import {
	PluginArtifactCompiler,
	type WorkbenchArtifactCompilations,
} from './development/PluginArtifactCompiler'

// A compensation Host reuses the accepted plan, never a newly overwritten package inventory.
// Artifact bytes still pass coordinator validation; a deleted old revision cannot be restored.
type AcceptedWorkbenchInputs = Readonly<{
	compilations: WorkbenchArtifactCompilations
	sources: ReadonlySet<string>
	i18n: ReadonlyMap<string, WorkbenchTranslationWatch>
}>
type WorkbenchTranslationWatch = Readonly<{
	watchRoots: readonly string[]
	matchesSource(file: string): boolean
}>
const acceptedInputs = new WeakMap<HostViteCatalog, AcceptedWorkbenchInputs>()

export { workbenchSourceShell, type WorkbenchSourceShellOptions } from './development/source-shell'

export type WorkbenchArtifactsOptions = Readonly<{ cacheDir?: string }>

/** Admits source compilations and installed package inventories with Host's semantic candidate. */
export function workbenchArtifacts(
	options: WorkbenchArtifactsOptions = {},
): Plugin<HostVitePluginApi> {
	return {
		name: 'pluxel:workbench-artifacts',
		apply: 'serve',
		api: {
			pluxelHost: {
				async attach({ host, server, semantics, catalog: initialCatalog, profile, startup }) {
					const environment = resolveHostEnv(startup.env)
					const removeUrlPrinter = installPluxelViteUrlPrinter(server, {
						publicOrigin: environment.publicOrigin,
						workbenchBasePath: () => workbenchShellMount(host.ctx),
					})
					const backend = readWorkbenchBackend(host.ctx.service(WorkbenchHost))
					const compiler = new PluginArtifactCompiler(
						host.ctx,
						{
							coordinator: backend.artifactCoordinator,
							producerStatus: backend.producerStatus,
							viteServer: server,
						},
						{
							cacheDir: options.cacheDir,
							packageMode: profile === 'production' ? 'distribution' : 'development',
							deferBackgroundBuilds: profile === 'development',
						},
					)
					let sources = new Set<string>()
					let watchedProjects = new Map<string, WorkbenchTranslationWatch>()
					const watchedFiles = new Set<string>()
					const watchSources = () => {
						const added: string[] = []
						for (const file of sources) {
							if (watchedFiles.has(file)) continue
							watchedFiles.add(file)
							added.push(file)
						}
						for (const project of watchedProjects.values()) {
							for (const root of project.watchRoots) {
								if (watchedFiles.has(root)) continue
								watchedFiles.add(root)
								added.push(root)
							}
						}
						if (added.length > 0) server.watcher.add(added)
					}
					const tracksTranslation = (file: string) =>
						[...watchedProjects.values()].some((project) => project.matchesSource(file))
					const readInputs = async (catalog: HostViteCatalog, batch?: HostViteBatch) => {
						const modules = new Set(catalog.modules)
						// New paths, resolution inputs or unknown ownership can change an existing
						// renderer graph without touching any of its previously resolved files.
						const ordinaryEdits =
							profile === 'development' &&
							batch &&
							!batch.full &&
							batch.changes.every(
								({ file, type }) =>
									type === 'update' &&
									(tracksTranslation(file) ||
										((modules.has(file) || sources.has(file)) &&
											/\.(?:[cm]?[jt]sx?|s?css|sass|less|md)$/i.test(file))),
							)
						semantics.invalidateWorkbench(
							ordinaryEdits ? batch.changes.map(({ file }) => file) : undefined,
						)
						const selected = new Set(catalog.definitions.map(pluginDefinitionIndexKey))
						const [producers, content, packaged] = await Promise.all([
							semantics.workbenchCompilations(selected),
							semantics.workbenchContentCompilations(selected),
							readLoadedWorkbenchArtifacts(semantics.builtDefinitionModules(modules), selected),
						]).catch(async (error) => {
							if (watchedProjects.size > 0) {
								// A valid pathPattern can point to messages that fail compilation. Watch those paths
								// so fixing a translation can recover the next candidate.
								const { readPluxelParaglideProject } =
									await import('@pluxel/rolldown/internal/i18n')
								const projects = await Promise.allSettled(
									[...watchedProjects.keys()].map((root) => readPluxelParaglideProject(root)),
								)
								for (const result of projects) {
									if (result.status === 'fulfilled' && result.value) {
										watchedProjects.set(result.value.packageRoot, result.value)
									}
								}
								watchSources()
							}
							throw error
						})
						return {
							compilations: {
								producers: producers as WorkbenchArtifactCompilations['producers'],
								content: content as WorkbenchArtifactCompilations['content'],
								packaged,
							},
							sources: new Set([
								...producers.flatMap((entry) => entry.sources),
								...content.flatMap((entry) => entry.sources),
							]),
							i18n: new Map(
								producers.flatMap(({ i18n }) =>
									(i18n ?? []).map((project) => [project.packageRoot, project] as const),
								),
							),
						}
					}
					const prepareInputs = async (
						catalog: HostViteCatalog,
						input: AcceptedWorkbenchInputs,
					): Promise<HostViteCandidate> => {
						for (const source of input.sources) sources.add(source)
						for (const [root, project] of input.i18n) watchedProjects.set(root, project)
						watchSources()
						const prepared = await compiler.prepareWorkbenchArtifacts(input.compilations)
						let settled = false
						return {
							commit: () => {
								if (settled) return
								settled = true
								prepared.commit()
								acceptedInputs.set(catalog, input)
								sources = new Set(input.sources)
								watchedProjects = new Map(input.i18n)
							},
							rollback: () => {
								if (settled) return
								settled = true
								prepared.rollback()
							},
						}
					}
					const prepareCandidate = async (catalog: HostViteCatalog, batch?: HostViteBatch) =>
						prepareInputs(catalog, await readInputs(catalog, batch))
					try {
						const initial = await prepareInputs(
							initialCatalog,
							acceptedInputs.get(initialCatalog) ?? (await readInputs(initialCatalog)),
						)
						initial.commit()
					} catch (error) {
						removeUrlPrinter()
						await compiler.dispose()
						throw error
					}
					return {
						prepareCandidate,
						afterStart: () => {
							compiler.releaseBackgroundBuilds()
						},
						tracks: (file: string) => sources.has(file) || tracksTranslation(file),
						dispose: async () => {
							removeUrlPrinter()
							await compiler.dispose()
						},
					}
				},
			},
		},
	}
}
