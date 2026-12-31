import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	hostSharedPackages,
	resolveNativeImport,
	importPackageName,
	assertSharedPackageVersion,
} from '@pluxel/host/internal'
import {
	assertSharedRuntimeAdmission,
	installedSharedRuntimeVersion,
	participatesInSharedRuntime,
	readSharedRuntimePackage,
	sharedRuntimeForImport,
} from '@pluxel/host/internal/shared-runtime'
import { resolveWithOxc } from '@pluxel/rolldown/resolver/oxc'
import { normalizePath, type Plugin } from 'vite'
import {
	registerHostClassifierInvalidator,
	registerHostProtectedPackages,
	registerHostSingleton,
	HOST_VITE_ENVIRONMENT,
} from './environment'

const directory = dirname(fileURLToPath(import.meta.url))

export type HostViteSingletonsOptions = Readonly<{ sharedPackages?: readonly string[] }>

/**
 * Pin Core/Host to this driver and explicitly selected packages to the application installation.
 * Use with hostVite() or the Services Vite preset. Package names include exported subpaths.
 * Omitted sharedPackages selects only Core/Host.
 */
export function hostViteSingletons(options: HostViteSingletonsOptions = {}): Plugin {
	if (
		!options ||
		typeof options !== 'object' ||
		(Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)
	)
		throw new TypeError('[host-vite] singletons options must be a plain object')
	for (const key of Object.keys(options))
		if (key !== 'sharedPackages') throw new TypeError(`[host-vite] unsupported ${key}`)
	let shared = hostSharedPackages({ root: directory, packages: options.sharedPackages })
	const packages = Object.freeze([...shared.keys()])
	let root = directory
	const canonicalPaths = new Map<string, string>()
	const verifiedSingletons = new Map<string, string>()
	const verifiedRuntimes = new Map<string, { id: string; external: boolean } | null>()
	const clearCaches = () => {
		canonicalPaths.clear()
		verifiedSingletons.clear()
		verifiedRuntimes.clear()
	}
	return {
		name: 'pluxel:host-singletons',
		enforce: 'pre',
		applyToEnvironment(environment) {
			return environment.name === HOST_VITE_ENVIRONMENT || environment.config.consumer === 'client'
		},
		configResolved(config) {
			root = config.root
			shared = hostSharedPackages({ root: config.root, packages })
			clearCaches()
			registerHostProtectedPackages(config, shared.keys())
		},
		configureServer(server) {
			const hostEnv = server.environments[HOST_VITE_ENVIRONMENT]
			if (hostEnv) registerHostClassifierInvalidator(hostEnv, clearCaches)
		},
		watchChange(id) {
			if (id.endsWith('package.json') || id.endsWith('pnpm-workspace.yaml')) clearCaches()
		},
		resolveId(source, _importer, resolveOptions) {
			if (
				source.startsWith('.') ||
				source.startsWith('/') ||
				source.startsWith('\0') ||
				source.startsWith('node:')
			)
				return null
			const runtime = sharedRuntimeForImport(source)
			if (
				runtime &&
				_importer &&
				!_importer.startsWith('\0') &&
				(!resolveOptions?.ssr || this.environment.name === HOST_VITE_ENVIRONMENT)
			) {
				const importer = _importer.split('?', 1)[0]!
				const importerDir = dirname(importer)
				const runtimeKey = `${resolveOptions?.ssr ? 'ssr' : 'client'}\0${importerDir}\0${source}`
				const cachedRuntime = verifiedRuntimes.get(runtimeKey)
				if (cachedRuntime !== undefined) {
					if (cachedRuntime && resolveOptions?.ssr && this.environment.mode === 'dev')
						registerHostSingleton(this.environment, cachedRuntime.id)
					return cachedRuntime
				}
				const publisher = readSharedRuntimePackage(importer, runtime)
				if (
					publisher &&
					(publisher.owner === runtime.owner || participatesInSharedRuntime(publisher))
				) {
					const conditions = {
						conditionNames: [resolveOptions?.ssr ? 'node' : 'browser', 'import', 'default'],
					}
					const owner = resolveWithOxc(shared.get(runtime.owner) ?? root, runtime.entry, conditions)
					if (!owner)
						throw new Error(
							`[host/vite] Cannot resolve ${runtime.owner} for shared ${runtime.name} in ${publisher.owner}`,
						)
					const canonical = resolveWithOxc(dirname(owner.path), runtime.name, conditions)
					if (!canonical) throw new Error(`[host/vite] Cannot resolve Core runtime ${runtime.name}`)
					const actual = resolveWithOxc(importerDir, source, conditions)
					assertSharedRuntimeAdmission({
						runtime,
						package: publisher,
						supportedVersion: installedSharedRuntimeVersion(canonical.path, runtime),
						actualVersion: actual ? installedSharedRuntimeVersion(actual.path, runtime) : undefined,
						actualEntry: actual?.path,
						development: publisher.dev !== undefined || publisher.marker === undefined,
						operation: 'host/vite',
					})
					const selected = resolveWithOxc(dirname(owner.path), source, conditions)
					if (!selected) throw new Error(`[host/vite] Cannot resolve shared ${source}`)
					const resolved = { id: selected.path, external: !!resolveOptions?.ssr }
					verifiedRuntimes.set(runtimeKey, resolved)
					if (resolveOptions?.ssr && this.environment.mode === 'dev')
						registerHostSingleton(this.environment, selected.path)
					return resolved
				}
				verifiedRuntimes.set(runtimeKey, null)
			}
			if (!resolveOptions?.ssr || this.environment.name !== HOST_VITE_ENVIRONMENT) return null
			// The public SDK is a Host namespace, with the same native identity in both loaders.
			const specifier =
				source === '@pluxel/agent-sdk/host' ? '@pluxel/host/internal/agent/host' : source
			const base = shared.get(importPackageName(specifier))
			if (base) {
				let path = canonicalPaths.get(specifier)
				if (!path) {
					path = normalizePath(resolveNativeImport(base, specifier))
					canonicalPaths.set(specifier, path)
				}
				if (_importer && !_importer.startsWith('\0')) {
					const importer = _importer.split('?')[0]!
					const verifyKey = `${dirname(importer)}\0${source}`
					if (verifiedSingletons.get(verifyKey) !== path) {
						const owner =
							specifier === source ? importer : resolveNativeImport(dirname(importer), source)
						const actual = resolveNativeImport(dirname(owner), specifier)
						assertSharedPackageVersion({
							specifier,
							actual,
							canonical: path,
							importer,
						})
						verifiedSingletons.set(verifyKey, path)
					}
				}
				if (this.environment.mode === 'dev') registerHostSingleton(this.environment, path)
				return { id: path, external: true }
			}
			return null
		},
	}
}
