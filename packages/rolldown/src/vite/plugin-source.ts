import { isBuiltin } from 'node:module'
import { dirname, resolve } from 'pathe'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/vite'
import { perEnvironmentPlugin, type Plugin } from 'vite'
import { parsePluginTargets, type HostTarget } from '@pluxel/core/plugin-targets'
import { createParaglideViteIntegration, type ParaglideViteUpdates } from '../i18n/vite.ts'
import { pluxelTargetsPlugin } from '../plugin-targets/plugin.ts'
import { authoringSourcePlugin } from '../rolldown/plugins/authoringSourcePlugin.ts'
import { configSourcePlugin } from '../rolldown/plugins/configSourcePlugin.ts'
import {
	createPluginSemanticsPlugin,
	type PluginSemanticsCollector,
	type PluginSemanticsPluginOptions,
} from '../rolldown/plugins/pluginSemanticsPlugin.ts'
import { isBrowserConsumerEnvironment } from './environment.ts'

export type PluxelOptions = Readonly<{
	/** Source root relative to Vite's root. Defaults to the manifest's directory or Vite's root. */
	root?: string
	/** Plugin package manifest relative to Vite's root. Its public exports define Plugin identities. */
	packageJsonPath?: string
	/** Further roots with stable logical names. Relative paths resolve from the source root. */
	sourceSpaces?: PluginSemanticsPluginOptions['sourceSpaces']
	/** Select named Vite environments. Defaults to every environment of this registration. */
	environments?: readonly string[]
	/** Check declarations of packages reached by each selected environment. */
	target?: HostTarget
	/** Source files to transform. Defaults to the compiler's supported source extensions. */
	include?: string | string[]
	/** Source files to exclude from the transforms. */
	exclude?: string | string[]
	/** Embed declared database migrations in source. @defaultValue false */
	database?: boolean
}>

export type PluginSourceVitePipeline = Readonly<{
	plugins: readonly Plugin[]
	paraglide: ParaglideViteUpdates
	semantics: Omit<PluginSemanticsCollector, 'plugin'>
}>

type HostSourceOptions = Readonly<{
	environment: string
	watchParaglideInputs?: (files: readonly string[]) => Promise<void>
	onCollector(collector: PluginSemanticsCollector): void
}>

const decorator = { legacy: true, emitDecoratorMetadata: false }

/** Check and compile Pluxel source in selected Vite environments. */
export function pluxel(options: PluxelOptions = {}): Plugin[] {
	return createSourcePipeline(options).plugins
}

/** Host admission reads the collector and translation state from the installed pipeline. */
export function createPluginSourceVitePipeline(
	options: Pick<PluxelOptions, 'root' | 'sourceSpaces'> & {
		environment: string
		watchParaglideInputs?: HostSourceOptions['watchParaglideInputs']
	},
): PluginSourceVitePipeline {
	const { environment, watchParaglideInputs, ...source } = options
	let collector: PluginSemanticsCollector | undefined
	const { plugins, paraglide } = createSourcePipeline(
		{ ...source, environments: [environment] },
		{
			environment,
			watchParaglideInputs,
			onCollector: (value) => {
				collector = value
			},
		},
	)
	return Object.freeze({
		plugins: Object.freeze(plugins),
		paraglide,
		get semantics() {
			if (!collector)
				throw new Error(
					'[pluxel] Host semantic facts are unavailable before Vite configures its environment',
				)
			return collector
		},
	})
}

function createSourcePipeline(options: PluxelOptions, host?: HostSourceOptions) {
	const target =
		options.target === undefined ? undefined : parsePluginTargets([options.target])?.[0]
	const names = options.environments
	if (names !== undefined && (!Array.isArray(names) || names.length === 0)) {
		throw new TypeError('[pluxel] environments must contain at least one Vite environment name')
	}
	const selected = names === undefined ? undefined : new Set(names)
	const matches = (name: string) => selected === undefined || selected.has(name)
	let root: string
	let packageJsonPath: string | undefined
	const configPlugin: Plugin = {
		name: 'pluxel:config',
		config(config) {
			return {
				...(config.oxc === false ? {} : { oxc: { decorator } }),
				...(config.server?.watch === null
					? {}
					: { server: { watch: { ignored: ['**/.pluxel/**'] } } }),
			}
		},
		configResolved(config) {
			// A separate Worker build inherits the parent resolved OXC options after running its
			// config hooks. The Worker owns this resolved config and its replacement decorator options.
			if (config.isWorker && config.oxc !== false) {
				Object.assign(config, { oxc: { ...config.oxc, decorator } })
			}
			packageJsonPath = options.packageJsonPath && resolve(config.root, options.packageJsonPath)
			root = resolve(
				config.root,
				options.root ?? (packageJsonPath ? dirname(packageJsonPath) : '.'),
			)
			// A Host can share its Vite config with a client build. Its private server
			// environment is only registered by the serve-side Host plugin.
			if (host) return
			const available = config.isWorker ? ['client'] : Object.keys(config.environments)
			const unknown = [...(selected ?? [])].filter((name) => !available.includes(name))
			if (unknown.length > 0) {
				throw new TypeError(
					`[pluxel] Unknown Vite environments ${unknown.join(', ')}. Configured environments: ${available.join(', ')}`,
				)
			}
		},
	}
	// Vite only supplies resolved mode/env to top-level configResolved hooks.
	const preprocessors = [PreprocessorDirectives()].flat()
	for (const plugin of preprocessors) {
		plugin.applyToEnvironment = (environment) =>
			matches(environment.name) || Boolean(host && isBrowserConsumerEnvironment(environment))
	}
	const translations = createParaglideViteIntegration(
		{
			get root() {
				return root
			},
		},
		host?.watchParaglideInputs
			? { environment: host.environment, watch: host.watchParaglideInputs }
			: undefined,
	)
	const translate = translations.plugin.applyToEnvironment!
	translations.plugin.applyToEnvironment = (environment) =>
		host || matches(environment.name) ? translate.call(translations.plugin, environment) : false
	const browserImports: Plugin = {
		name: 'pluxel:browser-node-imports',
		enforce: 'pre',
		applyToEnvironment(environment) {
			return (
				isBrowserConsumerEnvironment(environment) && (Boolean(host) || matches(environment.name))
			)
		},
		async resolveId(source, importer, resolveOptions) {
			if (!isBuiltin(source)) return null
			// Ask Vite first so an explicitly configured browser implementation remains usable.
			const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true })
			if (resolved?.id.startsWith('__vite-browser-external')) {
				this.error(
					`[pluxel] Node-only import ${JSON.stringify(source)} in browser module ${JSON.stringify(importer ?? '<entry>')}; move it to server code or provide a browser implementation.`,
				)
			}
			return resolved
		},
	}
	const source = perEnvironmentPlugin('pluxel:source', async (environment) => {
		if (!matches(environment.name)) return false

		const { include, exclude } = options
		const semantics = createPluginSemanticsPlugin({
			root,
			packageJsonPath,
			sourceSpaces: options.sourceSpaces,
			include,
			exclude,
		})
		host?.onCollector(semantics)
		const plugins: Plugin[] = [authoringSourcePlugin({ include, exclude }) as Plugin]
		if (target) plugins.unshift(pluxelTargetsPlugin({ target }) as Plugin)
		if (options.database) {
			const { databaseSourceVitePlugin } = await import('./database-source.ts')
			plugins.push(databaseSourceVitePlugin({ root }))
		}
		plugins.push(semantics.plugin as Plugin, configSourcePlugin({ include, exclude }) as Plugin)
		// Vite defaults lifecycle hooks to the client graph. Standalone instances own their
		// graph's lifecycle. Host admission can already hold an artifact generation when
		// Vite lazily starts the Host environment.
		if (!host) {
			for (const plugin of plugins) {
				plugin.perEnvironmentStartEndDuringDev = true
				plugin.perEnvironmentWatchChangeDuringDev = true
			}
		}
		return plugins
	})
	source.enforce = 'pre'
	return {
		plugins: [configPlugin, ...preprocessors, translations.plugin, browserImports, source],
		paraglide: translations.updates,
	}
}
