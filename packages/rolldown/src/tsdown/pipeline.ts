import type { HostRuntime } from '@pluxel/core/plugin-targets'
import type { OutputChunk, Plugin } from 'rolldown'
import Macros from 'unplugin-macros/rolldown'
import PreprocessorDirectives from 'unplugin-preprocessor-directives/rollup'
import type { InlineConfig, TsdownPluginOption } from 'vite-plus/pack'
import { artifactBuildPlugin } from '../artifacts/build-plugin'
import { parseStandaloneWithLang } from '../compiler/ast'
import { configSchemaPlugin } from '../compiler/config-schema'
import { createSemanticsPlugin } from '../compiler/semantics'
import { sourceLintPlugin } from '../compiler/source-lint'
import { workbenchIconsPlugin } from '../workbench/icon-lowering'
import { controlPlugin } from '../control/plugin'
import { i18nRolldownPlugin } from '../i18n/rolldown-plugin'
import type { PluxelLintGroups } from '../lint/lint-groups'
import type { TsconfigDecoratorOptions } from '../typescript/tsconfig'
import {
	createPluginTransformOptions,
	isRedundantDecoratorConflictLog,
	type CompilerInputOptions,
} from './input-options'

export type PluginBuildPipelineOptions = {
	root: string
	lint?: PluxelLintGroups
	/** @internal Compile-time `import.meta.pluxel` facts injected for application bundles (omitted for target-neutral plugin packages). */
	runtime?: HostRuntime
	/** @internal Resolved tsconfig decorator facts used to inherit metadata emission and silence redundant conflict logs. */
	tsconfigDecorators?: TsconfigDecoratorOptions
	artifactBuildDir?: string
	node?: {
		minify?: boolean
		/** @internal Standalone deployment root owning traced native dependencies. */
		nativeDependencyRoot?: string
		/** @internal Static applications use this to trace native worker artifacts. */
		onNativeResidual?: (name: string, resolvedEntry: string) => void
		/** @internal Static applications clear native worker facts between generations. */
		onNativeResidualReset?: () => void
	}
	workbench?:
		| false
		| {
				buildDir?: string
				minify?: boolean
		  }
	additionalPlugins?: InlineConfig['plugins']
}

export type PluginBuildPipeline = {
	plugins: TsdownPluginOption[]
	inputOptions: CompilerInputOptions
	/** Exact compiler facts used by application output ownership. */
	semantics: ReturnType<typeof createSemanticsPlugin>
}

/**
 * Shared production compiler semantics for plugin sources.
 *
 * Output topology remains the caller's responsibility: plugin packages keep runtime peers
 * external, while static applications add their deployment closure and assembly plugins.
 */
export function createPluginBuildPipeline(
	options: PluginBuildPipelineOptions,
	selectWorkbenchDefinitions?: () => ReadonlySet<string>,
): PluginBuildPipeline {
	const semantics = createSemanticsPlugin({ root: options.root })
	return createPipeline(options, semantics, 'closure', selectWorkbenchDefinitions)
}

export function createPipeline(
	options: PluginBuildPipelineOptions,
	semantics: ReturnType<typeof createSemanticsPlugin>,
	typeImports: 'package' | 'closure',
	selectWorkbenchDefinitions?: () => ReadonlySet<string>,
	isSourceLintVerified?: (id: string, code: string) => boolean,
): PluginBuildPipeline {
	const workbench = options.workbench ?? {}
	const workbenchOptions = workbench === false ? {} : workbench
	return {
		semantics,
		plugins: [
			i18nRolldownPlugin(options.root),
			PreprocessorDirectives(),
			Macros(),
			sourceLintPlugin({
				get lint() {
					return options.lint
				},
				isVerified: isSourceLintVerified,
			}),
			semantics.plugin,
			workbenchIconsPlugin(),
			configSchemaPlugin(),
			controlPlugin({
				root: options.root,
				semantics,
				typeImports,
				bundleServices: options.node?.nativeDependencyRoot !== undefined,
			}),
			artifactBuildPlugin({
				root: options.root,
				buildDir: options.artifactBuildDir ?? workbenchOptions.buildDir,
				workbench:
					workbench === false
						? false
						: {
								minify: workbenchOptions.minify,
								compilations: () => semantics.workbenchCompilations(selectWorkbenchDefinitions?.()),
								contentCompilations: () =>
									semantics.workbenchContentCompilations(selectWorkbenchDefinitions?.()),
							},
				node: options.node,
			}),
			...toPluginArray(options.additionalPlugins),
			decoratorOutputGuardPlugin(options.tsconfigDecorators),
		],
		inputOptions: {
			transform: createPluginTransformOptions({
				emitDecoratorMetadata: options.tsconfigDecorators?.emitDecoratorMetadata,
				runtime: options.runtime,
			}),
		},
	}
}

function decoratorOutputGuardPlugin(tsconfigDecorators?: TsconfigDecoratorOptions): Plugin {
	let finalEmitDecoratorMetadata = tsconfigDecorators?.emitDecoratorMetadata ?? false
	return {
		name: 'pluxel:decorator-output-guard',
		options: {
			order: 'post',
			handler(inputOptions) {
				finalEmitDecoratorMetadata =
					inputOptions.transform?.decorator?.emitDecoratorMetadata ??
					tsconfigDecorators?.emitDecoratorMetadata ??
					false
			},
		},
		onLog(level, log) {
			if (
				isRedundantDecoratorConflictLog(level, log, tsconfigDecorators, finalEmitDecoratorMetadata)
			) {
				return false
			}
			return undefined
		},
		generateBundle(_, bundle) {
			for (const item of Object.values(bundle)) {
				if (item.type !== 'chunk') continue
				assertNoUnloweredDecorators(this, item)
			}
		},
	}
}

function assertNoUnloweredDecorators(
	context: { error(message: string): never },
	chunk: OutputChunk,
): void {
	// Decorators cannot appear in JS output without an `@` token.
	if (!chunk.code.includes('@')) return
	const ast = parseStandaloneWithLang(chunk.code, chunk.fileName)
	if (!ast) context.error(`[pluxel:build] failed to validate generated chunk ${chunk.fileName}`)
	if (hasUnloweredDecorators(ast)) {
		context.error(
			`[pluxel:build] generated chunk ${chunk.fileName} still contains decorator syntax; Pluxel plugin sources must use the shared legacy decorator transform`,
		)
	}
}

function hasUnloweredDecorators(value: unknown): boolean {
	if (!value || typeof value !== 'object') return false
	if (Array.isArray(value)) return value.some(hasUnloweredDecorators)
	const node = value as Record<string, unknown>
	if (Array.isArray(node.decorators) && node.decorators.length > 0) return true
	return Object.values(node).some(hasUnloweredDecorators)
}

function toPluginArray(plugins: InlineConfig['plugins']): TsdownPluginOption[] {
	if (!plugins) return []
	return Array.isArray(plugins) ? plugins : [plugins]
}
