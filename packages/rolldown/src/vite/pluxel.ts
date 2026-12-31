import { applicationModules } from './application'
import { isBuiltin } from 'node:module'
import { dirname, resolve } from 'pathe'
import picomatch from 'picomatch'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/vite'
import { perEnvironmentPlugin, type Plugin } from 'vite'
import {
	HOST_CATALOG_MODES,
	parsePluginTargets,
	type HostCatalogMode,
	type HostRuntime,
	type HostTarget,
} from '@pluxel/core/plugin-targets'
import { createParaglideViteIntegration, type ParaglideViteUpdates } from '../i18n/vite-plugin.ts'
import { targetResolvePlugin } from '../targets/resolve-plugin.ts'
import {
	createPluxelMetaDefine,
	PLUXEL_IMPORT_META_HINT,
	pruneJsForDevRuntime,
} from '../targets/runtime-meta.ts'
import { normalizePatterns } from '../compiler/ast.ts'
import { sourceLintPlugin } from '../compiler/source-lint.ts'
import { mayUseConfigs } from '../compiler/config-declarations.ts'
import { configSchemaPlugin } from '../compiler/config-schema.ts'
import { mayDefineWorkbench, workbenchIconsPlugin } from '../workbench/icon-lowering.ts'
import {
	createSemanticsPlugin,
	semanticHint,
	type PluginSemanticsCollector,
	type PluginSemanticsPluginOptions,
} from '../compiler/semantics.ts'
import { resolveLintGroups } from '../lint/manifest.ts'
import { type PluxelLintGroups } from '../lint/lint-groups.ts'
import { resolveTsconfigEmitDecoratorMetadata } from '../typescript/tsconfig.ts'
import { findNearestPackageJson } from '../workspace/manifest.ts'
import { isBrowserConsumerEnvironment } from './environment.ts'
import {
	createPrebuildPlugin,
	validatePrebuildContributors,
	type PluxelPrebuildContributor,
} from '../prebuild/index.ts'

export type {
	PluxelEvaluateDeclarationsOptions,
	PluxelEvaluateTransform,
	PluxelPrebuildContext,
	PluxelPrebuildContributor,
	PluxelPrebuildPackage,
	PluxelPrebuildPackageFragment,
} from '../prebuild/index.ts'

export type PluxelViteOptions = Readonly<{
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
	/** Override compile-time `import.meta.pluxel.catalog` mode for production builds. */
	catalog?: HostCatalogMode
	/** Build-time AOT prebuild contributors executed during production builds (`vite build`). */
	prebuild?: readonly PluxelPrebuildContributor[]
	/** Source files to transform. Defaults to the compiler's supported source extensions. */
	include?: string | string[]
	/** Source files to exclude from transforms and Node import diagnostics. */
	exclude?: string | string[]
	/** Override declared lint groups for this registration. Defaults to the package manifest. */
	lint?: PluxelLintGroups
	/** Embed declared database migrations in source. @defaultValue false */
	database?: boolean
}>

export type HostVitePipeline = Readonly<{
	plugins: readonly Plugin[]
	paraglide: ParaglideViteUpdates
	semantics: Omit<PluginSemanticsCollector, 'plugin'>
}>

type HostSourceOptions = Readonly<{
	environment: string
	watchParaglideInputs?: (files: readonly string[]) => Promise<void>
	matchesDisk?: (rawId: string, code: string) => boolean
	onCollector(collector: PluginSemanticsCollector): void
}>

/** Check and compile Pluxel source in selected Vite environments. */
export function pluxelVite(options: PluxelViteOptions = {}): Plugin[] {
	return createSourcePipeline(options).plugins
}

/** Host admission reads the collector and translation state from the installed pipeline. */
export function createHostVitePipeline(
	options: Pick<PluxelViteOptions, 'root' | 'sourceSpaces'> & {
		environment: string
		applicationEntry?: () => string | undefined
		watchParaglideInputs?: HostSourceOptions['watchParaglideInputs']
		matchesDisk?: HostSourceOptions['matchesDisk']
	},
): HostVitePipeline {
	const { environment, applicationEntry, watchParaglideInputs, matchesDisk, ...source } = options
	let collector: PluginSemanticsCollector | undefined
	const { plugins, paraglide } = createSourcePipeline(
		{ ...source, environments: [environment] },
		{
			environment,
			watchParaglideInputs,
			matchesDisk,
			onCollector: (value) => {
				collector = value
			},
		},
	)
	if (applicationEntry)
		plugins.push({
			...applicationModules(applicationEntry),
			applyToEnvironment: (env) => env.name === environment,
		})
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

function resolveViteEnvironmentRuntime(options: {
	readonly environmentName: string
	readonly consumer?: string
	readonly conditions?: readonly string[]
	readonly command: 'build' | 'serve'
	readonly explicitTarget?: HostTarget
	readonly explicitCatalog?: HostCatalogMode
	readonly host?: HostSourceOptions
}): HostRuntime | undefined {
	const { environmentName, consumer, conditions, command, explicitTarget, explicitCatalog, host } =
		options
	if (host) {
		if (environmentName === host.environment) {
			return { target: 'node', catalog: 'open' }
		}
		if (environmentName !== 'ssr' && consumer !== 'server') {
			return {
				target: 'embedded',
				catalog: command === 'serve' ? 'open' : 'fixed',
			}
		}
		return undefined
	}
	const resolvedTarget: HostTarget | undefined =
		explicitTarget ??
		(conditions?.includes('workerd')
			? 'cloudflare'
			: environmentName !== 'ssr' && consumer !== 'server'
				? 'embedded'
				: undefined)
	if (!resolvedTarget) return undefined
	const resolvedCatalog: HostCatalogMode =
		explicitCatalog ?? (command === 'serve' ? 'open' : resolvedTarget === 'node' ? 'open' : 'fixed')
	return {
		target: resolvedTarget,
		catalog: resolvedCatalog,
	}
}

function createSourcePipeline(options: PluxelViteOptions, host?: HostSourceOptions) {
	const explicitLint = resolveLintGroups({ lint: options.lint })
	const target =
		options.target === undefined ? undefined : parsePluginTargets([options.target])?.[0]
	if (options.catalog !== undefined && !HOST_CATALOG_MODES.includes(options.catalog)) {
		throw new TypeError(
			`[pluxel] catalog must be fixed or open; received ${JSON.stringify(options.catalog)}`,
		)
	}
	const catalog = options.catalog
	const prebuildContributors = validatePrebuildContributors(options.prebuild, '[pluxel] prebuild')
	const names = options.environments
	if (names !== undefined && (!Array.isArray(names) || names.length === 0)) {
		throw new TypeError('[pluxel] environments must contain at least one Vite environment name')
	}
	const selected = names === undefined ? undefined : new Set(names)
	const matches = (name: string) => selected === undefined || selected.has(name)
	let root: string
	let packageJsonPath: string | undefined
	let lint: PluxelLintGroups
	let explicitEmitDecoratorMetadata: boolean | undefined
	const configPlugin: Plugin = {
		name: 'pluxel:config',
		async config(config) {
			let oxcConfig:
				| {
						oxc: {
							decorator: {
								legacy: true
								emitDecoratorMetadata: boolean
							}
						}
				  }
				| Record<string, never> = {}
			if (config.oxc !== false) {
				const userDecorator = config.oxc?.decorator
				const explicitEmit = userDecorator?.emitDecoratorMetadata
				explicitEmitDecoratorMetadata = explicitEmit
				const configBase = resolve(config.root ?? process.cwd())
				const targetPackageJson = options.packageJsonPath
					? resolve(configBase, options.packageJsonPath)
					: undefined
				const targetRoot = resolve(
					configBase,
					options.root ?? (targetPackageJson ? dirname(targetPackageJson) : '.'),
				)
				const viteTsconfig =
					typeof (config as { tsconfig?: unknown }).tsconfig === 'string'
						? resolve(configBase, (config as { tsconfig: string }).tsconfig)
						: undefined
				const emitDecoratorMetadata =
					explicitEmit !== undefined
						? explicitEmit
						: await resolveTsconfigEmitDecoratorMetadata(targetRoot, viteTsconfig)
				oxcConfig = {
					oxc: {
						decorator: {
							...userDecorator,
							legacy: true,
							emitDecoratorMetadata,
						},
					},
				}
			}
			return {
				...oxcConfig,
				...(config.server?.watch === null
					? {}
					: { server: { watch: { ignored: ['**/.pluxel/**'] } } }),
			}
		},
		configEnvironment(name, envConfig, env) {
			if (!host && !matches(name)) return undefined
			const runtime = resolveViteEnvironmentRuntime({
				environmentName: name,
				consumer: envConfig.consumer,
				conditions: envConfig.resolve?.conditions,
				command: env.command,
				explicitTarget: target,
				explicitCatalog: catalog,
				host,
			})
			if (!runtime) return undefined
			const define = createPluxelMetaDefine(runtime)
			return {
				optimizeDeps: {
					rolldownOptions: {
						transform: { define },
					},
				},
				build: {
					rolldownOptions: {
						transform: { define },
					},
				},
			}
		},
		async configResolved(config) {
			packageJsonPath = options.packageJsonPath && resolve(config.root, options.packageJsonPath)
			root = resolve(
				config.root,
				options.root ?? (packageJsonPath ? dirname(packageJsonPath) : '.'),
			)
			// A separate Worker build inherits the parent resolved OXC options after running its
			// config hooks. The Worker owns this resolved config and its replacement decorator options.
			if (config.isWorker && config.oxc !== false) {
				const existingDecorator = config.oxc?.decorator
				const viteTsconfig =
					typeof (config as { tsconfig?: unknown }).tsconfig === 'string'
						? resolve(config.root, (config as { tsconfig: string }).tsconfig)
						: undefined
				const emitDecoratorMetadata =
					explicitEmitDecoratorMetadata ??
					(await resolveTsconfigEmitDecoratorMetadata(root, viteTsconfig))
				Object.assign(config, {
					oxc: {
						...config.oxc,
						decorator: {
							...existingDecorator,
							legacy: true,
							emitDecoratorMetadata,
						},
					},
				})
			}
			lint = resolveLintGroups({
				packageJsonPath: packageJsonPath ?? (await findNearestPackageJson(root)),
				lint: explicitLint,
			})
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
	const excludedBrowserImports =
		options.exclude && picomatch(normalizePatterns(options.exclude, []), { dot: true })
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
			const [file] = importer?.split('?', 1) ?? []
			if (file && excludedBrowserImports?.(file)) return null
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
	const semanticsByEnvironment = new Map<string, PluginSemanticsCollector>()
	const compiler = perEnvironmentPlugin('pluxel:compiler', async (environment) => {
		if (!matches(environment.name)) return false

		const { include, exclude } = options
		const semantics = createSemanticsPlugin({
			root,
			packageJsonPath,
			sourceSpaces: options.sourceSpaces,
			matchesDisk: host?.matchesDisk,
			include,
			exclude,
		})
		semanticsByEnvironment.set(environment.name, semantics)
		host?.onCollector(semantics)
		const plugins: Plugin[] = [sourceLintPlugin({ include, exclude, lint }) as Plugin]
		if (target) plugins.unshift(targetResolvePlugin(target) as Plugin)
		if (host) {
			// The Host may reuse Vite's propagated transforms only for plain modules.
			// Declaration and schema lowering can embed facts from other source files.
			plugins.push({
				name: 'pluxel:host-transform-policy',
				transform(code, id) {
					if (!/\.[cm]?[jt]sx?$/.test(id)) return null
					return {
						meta: {
							pluxelLocalTransform:
								!semanticHint(code) &&
								!code.includes('__setPluginDefinition') &&
								!mayUseConfigs(code) &&
								!mayDefineWorkbench(code),
						},
					}
				},
			})
		}
		// Control declarations use the preprocessed source, without generated migration arguments.
		plugins.push(semantics.plugin as Plugin)
		plugins.push(workbenchIconsPlugin({ include, exclude }) as Plugin)
		if (options.database) {
			const { databaseMigrationsPlugin } = await import('../database/vite-plugin.ts')
			plugins.push(databaseMigrationsPlugin({ root }))
		}
		plugins.push(configSchemaPlugin({ include, exclude }) as Plugin)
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
	compiler.enforce = 'pre'
	const runtimeMetaDevPlugin: Plugin = {
		name: 'pluxel:runtime-meta-dev',
		apply: 'serve',
		applyToEnvironment(environment) {
			return matches(environment.name) || Boolean(host && isBrowserConsumerEnvironment(environment))
		},
		transform: {
			filter: {
				id: {
					include: [/\.[cm]?[jt]sx?(?:\?.*)?$/],
					exclude: [/\.d\.[cm]?ts(?:\?.*)?$/],
				},
				code: PLUXEL_IMPORT_META_HINT,
			},
			handler(code, id) {
				const env = this.environment
				const runtime = resolveViteEnvironmentRuntime({
					environmentName: env.name,
					consumer: env.config.consumer,
					conditions: env.config.resolve?.conditions,
					command: env.config.command,
					explicitTarget: target,
					explicitCatalog: catalog,
					host,
				})
				if (!runtime) return null
				return pruneJsForDevRuntime(code, id, runtime)
			},
		},
	}
	const prebuildPlugins: Plugin[] =
		!host && prebuildContributors
			? [
					perEnvironmentPlugin('pluxel:prebuild', (environment) => {
						if (!matches(environment.name) || environment.config.command !== 'build') return false
						const envRuntime = resolveViteEnvironmentRuntime({
							environmentName: environment.name,
							consumer: environment.config.consumer,
							conditions: environment.config.resolve?.conditions,
							command: environment.config.command,
							explicitTarget: target,
							explicitCatalog: catalog,
							host,
						})
						return createPrebuildPlugin({
							instanceId: environment.name,
							getRoot: () => root,
							...(envRuntime ? { runtime: envRuntime } : {}),
							contributors: prebuildContributors,
							getPlugins: () =>
								(semanticsByEnvironment.get(environment.name)?.definitions() ?? [])
									.filter((d) => d.kind === 'plugin')
									.map((d) => d.definition),
						}) as Plugin
					}),
				]
			: []
	return {
		plugins: [
			configPlugin,
			...preprocessors,
			translations.plugin,
			browserImports,
			compiler,
			runtimeMetaDevPlugin,
			...prebuildPlugins,
		],
		paraglide: translations.updates,
	}
}
