import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { Plugin, TransformPluginContext } from 'rolldown'
import { resolveWithOxc } from '../../resolver/oxc'
import { createConfigSchemaSourceResolver } from './configSourcePlugin.ts'
import {
	parseStaticRuntimeDeclaration,
	type StaticRuntimeDeclarationFacts,
} from './staticConfigEnvironment.ts'
import { parseStandaloneWithLang } from './pluginUtils.ts'

export type StaticConfigEnvironmentDeclarationPluginOptions = {
	entry: string
	requireStaticPlugins?: boolean
	onDeclaration?(facts: StaticRuntimeDeclarationFacts): void
}

/** Production adapter for the shared static application declaration parser. */
export function staticConfigEnvironmentDeclarationPlugin(
	options: StaticConfigEnvironmentDeclarationPluginOptions,
): Plugin {
	const entry = resolve(options.entry)
	return {
		name: 'pluxel-static-application-declaration',
		async buildStart() {
			this.addWatchFile(entry)
			const code = await readFile(entry, 'utf8').catch((cause: unknown) => {
				this.error(
					`[static-application] failed to read entry ${entry}: ${cause instanceof Error ? cause.message : String(cause)}`,
				)
			})
			const ast = parseStandaloneWithLang(code, entry)
			if (!ast) this.error(`[static-application] failed to parse entry: ${entry}`)
			// Modules builds keep package imports external, so fall back to filesystem resolution when
			// inspecting external Plugin declarations and config bindings.
			const resolverContext: Pick<TransformPluginContext, 'resolve'> = {
				resolve: async (source, importer, resolveOptions) => {
					const resolved = await this.resolve(source, importer, resolveOptions)
					if (resolved && !resolved.external && isAbsolute(resolved.id)) return resolved
					if (!importer) return resolved
					const fallback = resolveWithOxc(dirname(importer), source, {
						conditionNames: ['node', 'import', 'module', 'production', 'default'],
					})
					return fallback
						? { id: fallback.path, external: false, moduleSideEffects: null, meta: {} }
						: resolved
				},
			}
			const facts = await parseStaticRuntimeDeclaration({
				requireStaticPlugins: options.requireStaticPlugins ?? true,
				ast,
				code,
				id: entry,
				sourceResolver: createConfigSchemaSourceResolver(resolverContext, (file) => {
					if (isAbsolute(file)) this.addWatchFile(file)
					return readFile(file, 'utf8')
				}),
				error: (message, detail) =>
					this.error(
						typeof detail?.node?.start === 'number'
							? { message, id: detail.file ?? entry, pos: detail.node.start }
							: message,
					),
			})
			options.onDeclaration?.(facts)
		},
	}
}
