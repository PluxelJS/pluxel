import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import type { HostRuntime, PluginDefinitionAddress, PrebuildKey } from '@pluxel/core'
import { DEFAULT_HOST_RUNTIME } from '@pluxel/core/plugin-targets'
import { RolldownMagicString, toSourceMap } from '../magic-string'
import { findApplicationFactoryCalls } from '../compiler/application-ast'
import { parseStandaloneWithLang, type EstreeNode } from '../compiler/ast'
import type { ViteCompatPlugin } from '../compiler/compat'
import {
	evaluateDeclarations,
	type PrebuildHostResolve,
	type PrebuildSourceModule,
} from './evaluate'
import { collectApplicationGraph, type PrebuildGraphHookContext } from './graph'
import { buildPackagePrebuildAssets } from './manifest'
import type {
	PluxelEvaluateDeclarationsOptions,
	PluxelEvaluateTransform,
	PluxelPackagePrebuildContext,
	PluxelPackagePrebuildContributor,
	PluxelPrebuildContext,
	PluxelPrebuildContributor,
	PluxelPrebuildPackageFragment,
} from './types'
export { validatePackagePrebuildContributors, validatePrebuildContributors } from './validate'

type ComputedPayload = Readonly<{
	/** Encoded JS expression replacing the slot string literal (`""` or `{ [id]: "<json>" }`). */
	expression: string
	/** Deterministic sha256 over canonical serialized payload for `augmentChunkHash`. */
	hash: string
}>

function makeSlotId(instanceId: string): string {
	const slug = instanceId.replaceAll(/[^A-Za-z0-9_]+/g, '_').slice(0, 32) || 'app'
	const hash = createHash('sha256').update(instanceId, 'utf8').digest('hex').slice(0, 12)
	return `${slug}_${hash}`
}

/** Escape `<`, U+2028, and U+2029 so embedded JSON string literals are safe inside HTML `<script>` modules. */
function serializeSafeJsString(value: string): string {
	return JSON.stringify(value)
		.replaceAll('<', '\\u003c')
		.replaceAll('\u2028', '\\u2028')
		.replaceAll('\u2029', '\\u2029')
}

function encodePayloadRecord(serializedById: ReadonlyMap<string, string>): ComputedPayload {
	if (serializedById.size === 0) {
		return Object.freeze({
			expression: '""',
			hash: createHash('sha256').update('empty', 'utf8').digest('hex'),
		})
	}
	const sortedIds = [...serializedById.keys()].sort()
	const hash = createHash('sha256')
	const entries: string[] = []
	for (const id of sortedIds) {
		const json = serializedById.get(id)!
		hash.update(id, 'utf8')
		hash.update('\0', 'utf8')
		hash.update(json, 'utf8')
		hash.update('\0', 'utf8')
		entries.push(`${serializeSafeJsString(id)}:${serializeSafeJsString(json)}`)
	}
	return Object.freeze({
		expression: `{${entries.join(',')}}`,
		hash: hash.digest('hex'),
	})
}

function escapeRegExp(value: string): string {
	return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function runSerializedContributors<
	TCtx,
	TContributor extends Readonly<{
		name: string
		key: PrebuildKey<any>
		build(ctx: TCtx): unknown | Promise<unknown>
	}>,
>(contributors: readonly TContributor[], ctx: TCtx, label: string): Promise<Map<string, string>> {
	const serializedById = new Map<string, string>()
	for (const contributor of contributors) {
		const produced = await contributor.build(ctx)
		if (produced === undefined) continue
		const validated = contributor.key.parse(produced)
		let serialized: string
		try {
			serialized = JSON.stringify(validated)
		} catch (cause) {
			throw new Error(
				`${label} Contributor "${contributor.name}" (${contributor.key.id}) returned a non-JSON-serializable value`,
				{ cause },
			)
		}
		// Round-trip verify JSON boundary so runtime deserialization matches build validation.
		contributor.key.parse(JSON.parse(serialized))
		serializedById.set(contributor.key.id, serialized)
	}
	return serializedById
}

export function createPrebuildPlugin(options: {
	instanceId?: string
	getRoot(): string
	runtime?: HostRuntime | ((ctx: PrebuildGraphHookContext) => HostRuntime | undefined)
	contributors: readonly PluxelPrebuildContributor[]
	getPlugins?(): readonly PluginDefinitionAddress[]
}): ViteCompatPlugin {
	const slotId = makeSlotId(options.instanceId ?? 'default')
	const virtualPayloadId = `\0pluxel:prebuild-payload:${slotId}`
	const slotToken = `__PLUXEL_PREBUILD_SLOT_${slotId}__`
	const slotLiteralPattern = new RegExp(`(["'])${escapeRegExp(slotToken)}\\1`, 'g')

	let hasBoundApplication = false
	let payloadTask: Promise<ComputedPayload> | undefined
	let computedHash: string | undefined

	async function runContributors(pluginCtx: PrebuildGraphHookContext): Promise<ComputedPayload> {
		const root = resolve(options.getRoot())
		const resolvedRuntime =
			(typeof options.runtime === 'function' ? options.runtime(pluginCtx) : options.runtime) ??
			DEFAULT_HOST_RUNTIME
		const discoveredPlugins = options.getPlugins ? options.getPlugins() : []

		const addWatchFile = (file: string): void => {
			pluginCtx.addWatchFile?.(resolve(file))
		}

		const graph = await collectApplicationGraph(root, pluginCtx, discoveredPlugins, addWatchFile)
		const hostResolve: PrebuildHostResolve | undefined = pluginCtx.resolve
			? async (source, importer) => {
					const hit = await pluginCtx.resolve!(source, importer, { skipSelf: true })
					if (!hit) return null
					return { id: hit.id, external: Boolean(hit.external) }
				}
			: undefined

		const runEvaluate = async <T>(
			extractOptions: PluxelEvaluateDeclarationsOptions,
		): Promise<T | readonly T[] | undefined> => {
			const modules = await graph.loadModulesForEvaluation(extractOptions.excludePackageRoots)
			const evalEnv = {
				runtime: resolvedRuntime,
				allModulesById: modules.allModulesById,
				...(hostResolve ? { hostResolve } : {}),
			}
			if (extractOptions.transform) {
				return evaluateDeclarations<T>(
					root,
					modules.modules,
					extractOptions as PluxelEvaluateDeclarationsOptions & {
						readonly transform: PluxelEvaluateTransform
					},
					evalEnv,
				)
			}
			return evaluateDeclarations<T>(
				root,
				modules.modules,
				extractOptions as PluxelEvaluateDeclarationsOptions & { readonly transform?: undefined },
				evalEnv,
			)
		}

		const prebuildCtx: PluxelPrebuildContext = {
			root,
			runtime: resolvedRuntime,
			packages: graph.packages,
			plugins: discoveredPlugins,
			addWatchFile,
			async readPackageFragments<T>(
				key: PrebuildKey<T>,
			): Promise<readonly PluxelPrebuildPackageFragment<T>[]> {
				const out: PluxelPrebuildPackageFragment<T>[] = []
				for (const pkg of graph.packages) {
					const value = await pkg.readFragment(key)
					if (value !== undefined) {
						out.push(Object.freeze({ package: pkg, value }))
					}
				}
				return Object.freeze(out)
			},
			evaluateDeclarations: runEvaluate as PluxelPrebuildContext['evaluateDeclarations'],
		}

		const serializedById = await runSerializedContributors(
			options.contributors,
			prebuildCtx,
			'[pluxel:prebuild]',
		)
		const payload = encodePayloadRecord(serializedById)
		computedHash = payload.hash
		return payload
	}

	return {
		name: `pluxel:prebuild:${slotId}`,
		buildStart() {
			hasBoundApplication = false
			payloadTask = undefined
			computedHash = undefined
		},
		resolveId(id) {
			if (id === virtualPayloadId) return virtualPayloadId
			return null
		},
		load(id) {
			if (id === virtualPayloadId) {
				return [
					`import { __decodePrebuildPayload } from '@pluxel/core/toolchain';`,
					`export default /*#__PURE__*/ __decodePrebuildPayload(${JSON.stringify(slotToken)});`,
				].join('\n')
			}
			return null
		},
		transform: {
			order: 'post',
			filter: {
				id: {
					include: [/\.[cm]?[jt]sx?(?:\?.*)?$/],
					exclude: [/\.d\.[cm]?ts(?:\?.*)?$/],
				},
				code: /define(?:Host)?Application/,
			},
			handler(code, rawId) {
				if (rawId.startsWith('\0')) return null
				if (!code.includes('defineApplication') && !code.includes('defineHostApplication')) {
					return null
				}
				const id = rawId.split('?', 1)[0]!
				const ast = parseStandaloneWithLang(code, id)
				if (!ast) return null
				const calls = findApplicationFactoryCalls(ast as unknown as EstreeNode)
				if (calls.length === 0) return null

				const output = new RolldownMagicString(code)
				hasBoundApplication = true
				output.prepend(
					`import { __bindApplicationPrebuild as __pluxelBindPrebuild } from '@pluxel/core/toolchain';\nimport __pluxelPrebuildPayload from ${JSON.stringify(virtualPayloadId)};\n`,
				)
				for (const call of calls) {
					output.appendLeft(call.start, '__pluxelBindPrebuild(')
					output.appendRight(call.end, ', __pluxelPrebuildPayload)')
				}
				return {
					code: output.toString(),
					map: toSourceMap(output, { hires: true }),
				}
			},
		},
		async buildEnd(error) {
			if (error || !hasBoundApplication) return
			payloadTask = runContributors(this)
			await payloadTask
		},
		augmentChunkHash(chunk) {
			if (!computedHash) return undefined
			if (chunk.moduleIds.includes(virtualPayloadId)) {
				return computedHash
			}
			return undefined
		},
		async renderChunk(code) {
			if (!code.includes(slotToken)) return null
			payloadTask ??= runContributors(this)
			const payload = await payloadTask

			const output = new RolldownMagicString(code)
			slotLiteralPattern.lastIndex = 0
			let match: RegExpExecArray | null
			let replaced = false
			while ((match = slotLiteralPattern.exec(code)) !== null) {
				output.overwrite(match.index, match.index + match[0].length, payload.expression)
				replaced = true
			}
			if (!replaced) return null
			return {
				code: output.toString(),
				map: toSourceMap(output, { hires: true }),
			}
		},
		generateBundle(_, bundle) {
			for (const item of Object.values(bundle)) {
				if (item.type === 'chunk' && item.code.includes(slotToken)) {
					this.error(
						`[pluxel:prebuild] Unresolved prebuild slot remained in chunk ${item.fileName}`,
					)
				}
			}
		},
	}
}

/**
 * Package-stage AOT prebuild plugin for `vp pack` (`pluginPackage({ prebuild })`).
 * Emits verified, target-neutral content-hashed JSON fragments under `<outDir>/prebuild/manifest.json`
 * so downstream applications can consume them directly without executing package JavaScript.
 */
export function createPackagePrebuildPlugin(options: {
	getRoot(): string
	contributors: readonly PluxelPackagePrebuildContributor[]
	getPlugins?(): readonly PluginDefinitionAddress[]
}): ViteCompatPlugin {
	return {
		name: 'pluxel:package-prebuild',
		generateBundle: {
			order: 'pre',
			async handler() {
				const root = await realpath(resolve(options.getRoot())).catch(() =>
					resolve(options.getRoot()),
				)
				const modules: PrebuildSourceModule[] = []
				const allModulesById = new Map<string, string>()

				for (const rawId of this.getModuleIds()) {
					const info = this.getModuleInfo(rawId)
					if (!info || typeof info.code !== 'string') continue
					allModulesById.set(rawId, info.code)
					if (rawId.startsWith('\0')) continue
					const clean = rawId.split('?', 1)[0]!
					if (!isAbsolute(clean)) continue
					const resolved = await realpath(clean).catch(() => resolve(clean))
					if (resolved !== root && !resolved.startsWith(root + sep)) continue
					if (!allModulesById.has(resolved)) allModulesById.set(resolved, info.code)
					modules.push({ id: resolved, code: info.code })
				}

				const hostResolve: PrebuildHostResolve = async (source, importer) => {
					const hit = await this.resolve(source, importer, { skipSelf: true })
					if (!hit) return null
					return { id: hit.id, external: Boolean(hit.external) }
				}

				const pkgCtx: PluxelPackagePrebuildContext = {
					root,
					plugins: options.getPlugins ? options.getPlugins() : [],
					addWatchFile: (file) => this.addWatchFile(resolve(file)),
					evaluateDeclarations: ((extractOptions: PluxelEvaluateDeclarationsOptions) => {
						// Omit `runtime` so package-stage prebuild stays strictly target/catalog-neutral
						// and fails closed if a top-level declaration depends on `import.meta.pluxel`.
						const evalEnv = { allModulesById, hostResolve }
						if (extractOptions.transform) {
							return evaluateDeclarations(
								root,
								modules,
								extractOptions as PluxelEvaluateDeclarationsOptions & {
									readonly transform: PluxelEvaluateTransform
								},
								evalEnv,
							)
						}
						return evaluateDeclarations(
							root,
							modules,
							extractOptions as PluxelEvaluateDeclarationsOptions & {
								readonly transform?: undefined
							},
							evalEnv,
						)
					}) as PluxelPackagePrebuildContext['evaluateDeclarations'],
				}

				const serializedById = await runSerializedContributors(
					options.contributors,
					pkgCtx,
					'[pluxel:package-prebuild]',
				)
				if (serializedById.size === 0) return
				const { files } = buildPackagePrebuildAssets(serializedById)
				for (const [fileName, source] of Object.entries(files)) {
					this.emitFile({ type: 'asset', fileName, source })
				}
			},
		},
	}
}
