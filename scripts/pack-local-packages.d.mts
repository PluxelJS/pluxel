export interface LocalPackageEntry {
	readonly name: string
	readonly packageRoot: string
	readonly manifest: {
		readonly name: string
		readonly version: string
		readonly [key: string]: unknown
	}
}

export interface PackedLocalPackage extends LocalPackageEntry {
	readonly tarball: string
}

export function resolveLocalPublishClosure(
	names: readonly string[],
	options?: Readonly<{ root?: string }>,
): Promise<LocalPackageEntry[]>

export function packLocalPackages(
	names: readonly string[],
	options: Readonly<{
		outDir: string
		includeClosure?: boolean
		concurrency?: number
		root?: string
		tarballName?: (manifest: LocalPackageEntry['manifest']) => string
	}>,
): Promise<PackedLocalPackage[]>
