import { spawn } from 'node:child_process'
import {
	build as runTsdown,
	type InlineConfig,
	type ResolvedConfig,
	type TsdownPlugin,
} from 'vite-plus/pack'
import type { BuildLogger, BuildRuntimeConfig, BuildSuccessHook } from './types'

type SuccessArgs = Parameters<BuildSuccessHook>

export interface TsdownRunnerOptions {
	context: BuildRuntimeConfig
	onSuccess?: BuildSuccessHook
	log: BuildLogger
	extraConfig?: TsdownOverride
}

/**
 * Official CLI runner. Watch owns the command process, including native tsdown restarts and stdin.
 * One-shot builds settle success hooks and release their bundles before returning.
 */
export async function runWithTsdown(options: TsdownRunnerOptions): Promise<void> {
	const { context, log } = options
	const overlay = (await resolveOverride(options.extraConfig, context)) ?? {}
	const configGroups = new WeakMap<ResolvedConfig['runBuild'], TsdownPlugin>()
	const successHooks = new WeakMap<ResolvedConfig, BuildSuccessHook>()
	const baseSuccess = combineOnSuccess([options.onSuccess, overlay.onSuccess], log)
	const bridge: TsdownPlugin = {
		name: 'pluxel:cli-config',
		tsdownConfig(config) {
			// tsdown owns loading and dependency watching. Merge the preset into the
			// newly loaded config on every startup and native restart.
			const userSuccess = config.onSuccess
			const combinedSuccess = userSuccess
				? combineOnSuccess([baseSuccess, userSuccess], log)
				: baseSuccess
			const merged = mergeInlineConfigs(config, overlay)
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
			const userPlugins = Array.isArray(config.plugins)
				? config.plugins.filter((plugin) => plugin !== bridge && plugin !== overlay.plugins)
				: []
			Object.assign(config, merged, {
				plugins: [group, userPlugins, overlay.plugins],
				watch: context.watch,
				onSuccess: context.watch ? combinedSuccess : undefined,
			})
			emitDebugInfo({
				enabled: context.debug,
				log,
				context,
				hasUserOverrides: Boolean(context.tsdownConfigPath),
				hasCliOverrides: Boolean(options.extraConfig),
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
		plugins: [bridge, overlay.plugins],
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

type TsdownOverride =
	| InlineConfig
	| ((context: BuildRuntimeConfig) => InlineConfig | Promise<InlineConfig>)

type TsdownDepsConfig = NonNullable<InlineConfig['deps']>
type NeverBundleValue = TsdownDepsConfig['neverBundle']
type AlwaysBundleValue = TsdownDepsConfig['alwaysBundle']
type OnlyBundleValue = TsdownDepsConfig['onlyBundle']
type BundleMatchValue = NeverBundleValue | AlwaysBundleValue
type BundleMatchFn = Extract<BundleMatchValue, (...args: any[]) => unknown>
type BundlePatternValue = Exclude<BundleMatchValue, BundleMatchFn | undefined>
type BundlePatternList = Exclude<BundlePatternValue, true>
const DEPRECATED_DEPS_KEYS = ['external', 'noExternal', 'inlineOnly'] as const

async function resolveOverride(
	override: TsdownOverride | undefined,
	context: BuildRuntimeConfig,
): Promise<InlineConfig | undefined> {
	if (!override) return undefined
	return typeof override === 'function' ? await override(context) : override
}

const SPECIAL_KEYS = new Set(['plugins', 'deps', 'inputOptions'])

function mergeInlineConfigs(user: InlineConfig, overlay: InlineConfig | undefined) {
	assertNoDeprecatedDepsKeys(user, 'tsdown user override')
	if (!overlay) return { ...user }

	assertNoDeprecatedDepsKeys(overlay, 'tsdown overlay')
	const merged: InlineConfig = { ...user }
	applyOverlay(merged as Record<string, unknown>, overlay as Record<string, unknown>)
	merged.deps = mergeDeps(user.deps, overlay.deps)
	merged.inputOptions = mergeInputOptions(user.inputOptions, overlay.inputOptions)
	return merged
}

function assertNoDeprecatedDepsKeys(config: InlineConfig, label: string) {
	const deprecated = DEPRECATED_DEPS_KEYS.filter((key) => key in config)
	if (deprecated.length === 0) return
	throw new Error(
		`${label} must use deps.* keys only; found deprecated keys: ${deprecated.join(', ')}`,
	)
}

function applyOverlay(target: Record<string, unknown>, overlay: Record<string, unknown>) {
	for (const [key, value] of Object.entries(overlay)) {
		if (value === undefined || SPECIAL_KEYS.has(key)) continue
		const current = target[key]
		if (isPlainObject(current) && isPlainObject(value)) {
			target[key] = { ...(current as Record<string, unknown>) }
			applyOverlay(target[key] as Record<string, unknown>, value as Record<string, unknown>)
		} else {
			target[key] = value
		}
	}
}

function mergeDeps(
	userDeps: InlineConfig['deps'],
	overlayDeps: InlineConfig['deps'],
): InlineConfig['deps'] | undefined {
	if (!overlayDeps) return userDeps
	if (!userDeps) return overlayDeps

	return {
		...userDeps,
		...overlayDeps,
		neverBundle: mergeBundleMatchers(userDeps.neverBundle, overlayDeps.neverBundle),
		alwaysBundle: mergeBundleMatchers(userDeps.alwaysBundle, overlayDeps.alwaysBundle),
		onlyBundle: mergeOnlyBundle(userDeps.onlyBundle, overlayDeps.onlyBundle),
	}
}

type InputOptionsOverride = NonNullable<InlineConfig['inputOptions']>
type InputOptionsHook = Extract<InputOptionsOverride, (...args: any[]) => unknown>

function mergeInputOptions(
	userValue: InlineConfig['inputOptions'],
	overlayValue: InlineConfig['inputOptions'],
): InlineConfig['inputOptions'] {
	if (!overlayValue) return userValue
	if (!userValue) return overlayValue
	if (isPlainObject(userValue) && isPlainObject(overlayValue)) {
		return mergePlainObjects(userValue, overlayValue) as Exclude<
			InputOptionsOverride,
			InputOptionsHook
		>
	}

	return async (options, format, context) => {
		const userOptions = await applyInputOptions(userValue, options, format, context)
		return applyInputOptions(overlayValue, userOptions, format, context)
	}
}

async function applyInputOptions(
	value: InputOptionsOverride,
	options: Parameters<InputOptionsHook>[0],
	format: Parameters<InputOptionsHook>[1],
	context: Parameters<InputOptionsHook>[2],
): Promise<Parameters<InputOptionsHook>[0]> {
	if (typeof value === 'function') {
		const result = await value(options, format, context)
		if (result == null) return options
		return result as Parameters<InputOptionsHook>[0]
	}
	return mergePlainObjects(
		options as unknown as Record<string, unknown>,
		value as unknown as Record<string, unknown>,
	) as Parameters<InputOptionsHook>[0]
}

function mergePlainObjects(
	base: Record<string, unknown>,
	overlay: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base }
	for (const [key, value] of Object.entries(overlay)) {
		const current = merged[key]
		merged[key] =
			isPlainObject(current) && isPlainObject(value) ? mergePlainObjects(current, value) : value
	}
	return merged
}

function mergeBundleMatchers<T extends BundleMatchValue>(
	userValue: T | undefined,
	overlayValue: T | undefined,
): T | undefined {
	if (!overlayValue) return userValue
	if (!userValue) return overlayValue
	if (overlayValue === true || userValue === true) return true as T

	const overlayIsFn = isBundleMatchFn(overlayValue)
	const userIsFn = isBundleMatchFn(userValue)
	if (!overlayIsFn && !userIsFn) {
		return [...toBundlePatternArray(userValue), ...toBundlePatternArray(overlayValue)] as T
	}

	const overlayFn = (overlayIsFn ? overlayValue : createBundleMatcher(overlayValue)) as (
		...args: any[]
	) => unknown
	const userFn = (userIsFn ? userValue : createBundleMatcher(userValue)) as (
		...args: any[]
	) => unknown
	return ((...args: any[]) =>
		Boolean((overlayFn?.(...args) ?? false) || (userFn?.(...args) ?? false))) as T
}

function createBundleMatcher(patterns: BundlePatternValue): BundleMatchFn {
	if (patterns === true) return () => true
	const normalized = toBundlePatternArray(patterns)
	return (id: string) => normalized.some((pattern) => matchExternalPattern(pattern, id))
}

function toBundlePatternArray(patterns: BundlePatternList): Array<string | RegExp> {
	return Array.isArray(patterns) ? patterns : [patterns]
}

function matchExternalPattern(pattern: string | RegExp, id: string) {
	return pattern instanceof RegExp ? pattern.test(id) : pattern === id
}

function mergeOnlyBundle(
	userValue: OnlyBundleValue,
	overlayValue: OnlyBundleValue,
): OnlyBundleValue | undefined {
	if (overlayValue === undefined) return userValue
	if (userValue === undefined) return overlayValue
	if (overlayValue === false || userValue === false) return false
	return [...toOnlyBundleArray(userValue), ...toOnlyBundleArray(overlayValue)]
}

function toOnlyBundleArray(
	value: Exclude<OnlyBundleValue, false | undefined>,
): Array<string | RegExp> {
	return Array.isArray(value) ? value : [value]
}

function isBundleMatchFn(value: unknown): value is BundleMatchFn {
	return typeof value === 'function'
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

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
