import { spawn } from 'node:child_process'
import {
	build as runTsdown,
	type InlineConfig,
	type ResolvedConfig,
	type TsdownPlugin,
} from 'vite-plus/pack'
import type { BuildLogger, BuildRuntimeConfig, BuildSuccessHook } from '../cli/types'
import { packagePluginName } from './package'
import { flattenPlugins } from './plugins'

type SuccessArgs = Parameters<BuildSuccessHook>

export interface TsdownRunnerOptions {
	context: BuildRuntimeConfig
	onSuccess?: BuildSuccessHook
	log: BuildLogger
	packagePlugin?: TsdownPlugin
}

/**
 * Official CLI runner. Watch owns the command process, including native tsdown restarts and stdin.
 * One-shot builds settle success hooks and release their bundles before returning.
 */
export async function runWithTsdown(options: TsdownRunnerOptions): Promise<void> {
	const { context, log } = options
	const configGroups = new WeakMap<ResolvedConfig['runBuild'], TsdownPlugin>()
	const successHooks = new WeakMap<ResolvedConfig, BuildSuccessHook>()
	const baseSuccess = options.onSuccess
	const bridge: TsdownPlugin = {
		name: 'pluxel:cli-config',
		async tsdownConfig(config, inline) {
			const deprecated = DEPRECATED_DEPS_KEYS.filter((key) => key in config)
			if (deprecated.length > 0)
				throw new Error(
					`tsdown user override must use deps.* keys only; found deprecated keys: ${deprecated.join(', ')}`,
				)
			const userSuccess = config.onSuccess
			const combinedSuccess = userSuccess
				? combineOnSuccess([baseSuccess, userSuccess], log)
				: baseSuccess
			const group: TsdownPlugin = {
				name: 'pluxel:cli-config-resolved',
				tsdownConfigResolved(resolved) {
					const previous = configGroups.get(resolved.runBuild)
					if (previous && previous !== group)
						throw new Error('tsdown override must export a single config object or async function')
					configGroups.set(resolved.runBuild, group)
					if (combinedSuccess) successHooks.set(resolved, combinedSuccess)
				},
			}
			const plugins = await flattenPlugins(config.plugins)
			const userPlugins = plugins.filter((plugin) => plugin !== bridge)
			const packagePlugin = userPlugins.some(
				(plugin) => 'name' in plugin && plugin.name === packagePluginName,
			)
				? undefined
				: options.packagePlugin
			config.plugins = [group, userPlugins, packagePlugin]
			config.watch = context.watch
			config.onSuccess = context.watch ? combinedSuccess : undefined
			// tsdown captures the config hooks up front. Run its fallback only after
			// inspecting the loaded config, including on native watch restarts.
			await packagePlugin?.tsdownConfig?.(config, inline)
			emitDebugInfo({
				enabled: context.debug,
				log,
				context,
				hasUserOverrides: Boolean(context.tsdownConfigPath),
				hasCliOverrides: Boolean(packagePlugin),
				userSource: context.tsdownConfigPath,
				inlineConfig: config,
				plugins: config.plugins,
				hasUserOnSuccess: Boolean(userSuccess),
				hasCombinedOnSuccess: Boolean(combinedSuccess),
				hasBaseOnSuccess: Boolean(options.onSuccess),
			})
		},
	}
	const { bundles } = await runTsdown({
		config: context.tsdownConfigPath ?? false,
		...(context.tsdownConfigPath ? {} : { cwd: context.projectRoot }),
		watch: context.watch,
		plugins: [bridge],
	})

	try {
		if (!context.watch) {
			const controller = new AbortController()
			for (const bundle of bundles) {
				const onSuccess = successHooks.get(bundle.config) ?? baseSuccess
				await onSuccess?.(bundle.config, controller.signal)
				if (controller.signal.aborted) break
			}
		}
	} catch (error) {
		const cleanup = await Promise.allSettled(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const failures = cleanup.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : [],
		)
		if (failures.length > 0)
			throw new AggregateError(
				[error, ...failures],
				'Build hook failed and bundle cleanup failed',
				{ cause: error },
			)
		throw error
	}
	if (!options.context.watch) {
		const cleanup = await Promise.allSettled(bundles.map((bundle) => bundle[Symbol.asyncDispose]()))
		const failures = cleanup.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : [],
		)
		if (failures.length > 0) throw new AggregateError(failures, 'Build bundle cleanup failed')
	}
}

type TsdownDepsConfig = NonNullable<InlineConfig['deps']>
type NeverBundleValue = TsdownDepsConfig['neverBundle']
type AlwaysBundleValue = TsdownDepsConfig['alwaysBundle']
const DEPRECATED_DEPS_KEYS = ['external', 'noExternal', 'inlineOnly'] as const

type OnSuccessOverride = InlineConfig['onSuccess']

function combineOnSuccess(
	hooks: Array<OnSuccessOverride | undefined>,
	log: BuildLogger,
): BuildSuccessHook | undefined {
	const normalized = hooks
		.map((hook) => normalizeOnSuccess(hook, log))
		.filter((hook): hook is BuildSuccessHook => Boolean(hook))
	if (normalized.length === 0) return undefined

	return async (config, signal) => {
		for (const hook of normalized) {
			await hook(config, signal)
			if (signal.aborted) return
		}
	}
}

function normalizeOnSuccess(
	hook: OnSuccessOverride | undefined,
	log: BuildLogger,
): BuildSuccessHook | undefined {
	if (!hook) return undefined
	if (typeof hook === 'string') {
		return (config: SuccessArgs[0], signal: SuccessArgs[1]) =>
			runShellCommand(hook, config.cwd, signal, log)
	}

	return hook
}

function runShellCommand(command: string, cwd: string, signal: AbortSignal, log: BuildLogger) {
	log(`[build] exec: ${command}`)
	return new Promise<void>((resolvePromise, reject) => {
		const child = spawn(command, {
			cwd,
			shell: true,
			stdio: 'inherit',
			env: process.env,
		})

		const abort = () => {
			if (child.killed) return
			child.kill()
		}

		signal.addEventListener('abort', abort, { once: true })
		child.on('exit', (code) => {
			signal.removeEventListener('abort', abort)
			if (code === 0) resolvePromise()
			else reject(new Error(`Command "${command}" failed with exit code ${code ?? 'unknown'}`))
		})
		child.on('error', (error) => {
			signal.removeEventListener('abort', abort)
			reject(error)
		})
	})
}

interface DebugInfoArgs {
	enabled: boolean
	log: BuildLogger
	context: BuildRuntimeConfig
	hasUserOverrides: boolean
	userSource?: string
	hasCliOverrides: boolean
	inlineConfig: InlineConfig
	plugins?: InlineConfig['plugins']
	hasUserOnSuccess: boolean
	hasCombinedOnSuccess: boolean
	hasBaseOnSuccess: boolean
}

function emitDebugInfo(args: DebugInfoArgs) {
	if (!args.enabled) return
	const snapshot = createDebugSnapshot(args)
	const formatted = JSON.stringify(snapshot, null, 2)
	args.log(`[build] tsdown config snapshot:\n${formatted}`)
}

interface TsdownDebugSnapshot {
	projectRoot: string
	cwd?: string
	watch?: boolean
	overridePath?: string
	overrides: {
		userConfig: boolean
		userSource?: string
		cliOverlay: boolean
	}
	hooks: {
		base: boolean
		user: boolean
		final: boolean
	}
	tsdown: ReturnType<typeof summarizeInlineConfig>
}

function createDebugSnapshot(args: DebugInfoArgs): TsdownDebugSnapshot {
	return {
		projectRoot: args.context.projectRoot,
		cwd: args.inlineConfig.cwd,
		watch: Boolean(args.inlineConfig.watch),
		overridePath: args.context.tsdownConfigPath,
		overrides: {
			userConfig: args.hasUserOverrides,
			userSource: args.userSource,
			cliOverlay: args.hasCliOverrides,
		},
		hooks: {
			base: args.hasBaseOnSuccess,
			user: args.hasUserOnSuccess,
			final: args.hasCombinedOnSuccess,
		},
		tsdown: summarizeInlineConfig(args.inlineConfig, args.plugins),
	}
}

function summarizeInlineConfig(config: InlineConfig, plugins?: InlineConfig['plugins']) {
	return {
		entry: sanitizeDebugValue(config.entry),
		format: sanitizeDebugValue(config.format),
		target: sanitizeDebugValue(config.target),
		dts: sanitizeDebugValue(config.dts),
		tsconfig: sanitizeDebugValue(config.tsconfig),
		env: sanitizeDebugValue(config.env),
		minify: sanitizeDebugValue(config.minify),
		treeshake: sanitizeDebugValue(config.treeshake),
		copy: sanitizeDebugValue(config.copy),
		clean: sanitizeDebugValue(config.clean),
		sourcemap: sanitizeDebugValue(config.sourcemap),
		deps: describeDeps(config.deps),
		plugins: describePlugins(plugins),
	}
}

function describeDeps(value: InlineConfig['deps']) {
	if (!value) return {}
	return {
		alwaysBundle: describeBundleMatcher(value.alwaysBundle),
		neverBundle: describeBundleMatcher(value.neverBundle),
		onlyBundle:
			value.onlyBundle === false
				? false
				: value.onlyBundle
					? (Array.isArray(value.onlyBundle) ? value.onlyBundle : [value.onlyBundle]).map((item) =>
							sanitizeDebugValue(item),
						)
					: undefined,
	}
}

function describeBundleMatcher(value: NeverBundleValue | AlwaysBundleValue) {
	if (!value) return []
	if (typeof value === 'function') return ['[function matcher]']
	const list = Array.isArray(value) ? value : [value]
	return list.map((item) => (item instanceof RegExp ? item.toString() : String(item)))
}

function describePlugins(plugins: InlineConfig['plugins']) {
	if (!plugins) return []
	const list = Array.isArray(plugins) ? plugins : [plugins]
	return list.map((plugin, index) => {
		if (!plugin) return { name: `plugin-${index + 1}`, type: typeof plugin }
		if (typeof plugin === 'function') {
			return { name: plugin.name || `plugin-${index + 1}`, type: 'function' }
		}
		if (typeof plugin === 'string') return { name: plugin }
		if (typeof plugin !== 'object') return { name: `plugin-${index + 1}`, type: typeof plugin }
		const name =
			typeof (plugin as { name?: unknown }).name === 'string' &&
			(plugin as { name?: string }).name?.length
				? (plugin as { name: string }).name
				: `plugin-${index + 1}`
		const enforce =
			typeof (plugin as { enforce?: unknown }).enforce === 'string'
				? (plugin as { enforce: string }).enforce
				: undefined
		return enforce ? { name, enforce } : { name }
	})
}

function sanitizeDebugValue<T>(value: T): unknown {
	return cloneValue(value, new WeakSet())
}

function cloneValue(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null) return null
	if (typeof value === 'undefined') return undefined
	if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean')
		return value
	if (typeof value === 'function') return '[function]'
	if (value instanceof RegExp) return value.toString()
	if (Array.isArray(value)) {
		return value.map((item) => cloneValue(item, seen))
	}
	if (typeof value === 'object') {
		if (seen.has(value as object)) return '[circular]'
		seen.add(value as object)
		const result: Record<string, unknown> = {}
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			result[key] = cloneValue(entry, seen)
		}
		return result
	}
	return String(value)
}
