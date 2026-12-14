export type StaticApplicationResidualDependencies = {
	packages?: readonly string[]
	fullTrace?: readonly string[]
}

export const BUNDLED_FRAMEWORK_PACKAGES = ['@pluxel/core', '@pluxel/host'] as const

/** @internal Validate and capture the residual package selection before asynchronous build hooks. */
export function resolveResidualDependencies(
	value: StaticApplicationResidualDependencies | undefined,
): Required<StaticApplicationResidualDependencies> {
	if (value !== undefined) {
		if (!value || typeof value !== 'object' || Array.isArray(value))
			throw new TypeError('[static-application] residualDependencies must be an object')
		for (const key of Object.keys(value))
			if (!['packages', 'fullTrace'].includes(key))
				throw new TypeError(`[static-application] residualDependencies includes unsupported ${key}`)
	}
	const packages = readResidualPackageList(value?.packages, 'packages')
	const fullTrace = [...new Set(readResidualPackageList(value?.fullTrace, 'fullTrace'))]
	for (const name of [...packages, ...fullTrace])
		if (BUNDLED_FRAMEWORK_PACKAGES.some((framework) => framework === name))
			throw new TypeError(
				`[static-application] ${name} must be bundled; it cannot be a residual dependency`,
			)
	return {
		packages: [...new Set([...packages, ...fullTrace])],
		fullTrace,
	}
}

function readResidualPackageList(value: readonly string[] | undefined, field: string): string[] {
	if (value === undefined) return []
	if (!Array.isArray(value)) {
		throw new TypeError(`[static-application] residualDependencies.${field} must be an array`)
	}
	return value.map((packageName, index) => {
		if (
			typeof packageName !== 'string' ||
			packageName.length === 0 ||
			/\s/.test(packageName) ||
			readPackageName(packageName) !== packageName ||
			(packageName.startsWith('@') && packageName.split('/').length !== 2)
		) {
			throw new TypeError(
				`[static-application] residualDependencies.${field}[${index}] must be a package name without a subpath`,
			)
		}
		return packageName
	})
}

export function readPackageName(id: string): string | null {
	if (!id || id.startsWith('.') || id.startsWith('/') || id.includes(':')) return null
	const [first, second] = id.split('/')
	if (!first) return null
	return first.startsWith('@') && second ? `${first}/${second}` : first
}
