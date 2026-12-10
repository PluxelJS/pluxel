import { lstatSync } from 'node:fs'
import { dirname, resolve } from 'pathe'

export function getRequestedPackageName(request: string): string | null {
	const segments = request.split('/')
	const packageName = request.startsWith('@')
		? segments.length >= 2 && segments[1]
			? `${segments[0]}/${segments[1]}`
			: null
		: segments[0]
	if (!packageName || !/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(packageName))
		return null
	return packageName
}

/** OXC exposes one string error for misses and malformed installed packages. A physical
 * package directory proves this is an installed-package failure, not an absent package. */
export function findInstalledPackageRoot(importer: string, request: string): string | null {
	if (request.startsWith('.') || request.startsWith('/') || request.startsWith('#')) return null
	const packageName = getRequestedPackageName(request)
	if (!packageName) return null
	let current = importer
	for (;;) {
		const candidate = resolve(current, 'node_modules', packageName)
		try {
			lstatSync(candidate)
			return candidate
		} catch (cause) {
			if (
				!(
					cause instanceof Error &&
					'code' in cause &&
					(cause.code === 'ENOENT' || cause.code === 'ENOTDIR')
				)
			) {
				throw new Error(
					`Cannot inspect installed package ${candidate} while resolving ${JSON.stringify(request)} from ${importer}`,
					{ cause },
				)
			}
		}
		const parent = dirname(current)
		if (parent === current) return null
		current = parent
	}
}
