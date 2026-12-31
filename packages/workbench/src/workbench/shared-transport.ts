import {
	assertSharedRuntimeAdmission,
	installedSharedRuntimeVersion,
	readSharedRuntimePackage,
	sharedRuntimes,
	type SharedRuntimePackage,
} from '@pluxel/host/internal/shared-runtime'

// Static compilation validates placements, source paths, and lowered icon glyphs using the same rules as runtime.
export {
	parseWorkbenchPlacement,
	parseWorkbenchSourcePath,
	type WorkbenchPlacement,
} from './entry-options.ts'
export {
	collectPlacementIcons,
	parseWorkbenchIconGlyph,
	parseWorkbenchIconGlyphMap,
	parseWorkbenchIconName,
	WORKBENCH_ICON_MAX_BYTES,
	WORKBENCH_ICON_MAX_PATHS,
	WORKBENCH_ICON_NAME_MAX_LENGTH,
	WORKBENCH_ICON_NAME_PATTERN,
	WORKBENCH_ICON_PATH_D_PATTERN,
	type WorkbenchIconGlyph,
	type WorkbenchIconGlyphMap,
	type WorkbenchIconPath,
} from './icon-glyph.ts'
export { nearestPackageManifest, readPackageManifest } from '@pluxel/host/internal/shared-runtime'

export type WorkbenchCapnwebPackage = SharedRuntimePackage

export function readWorkbenchCapnwebPackage(importer: string): WorkbenchCapnwebPackage | undefined {
	return readSharedRuntimePackage(importer, sharedRuntimes.workbenchCapnweb)
}

export function assertWorkbenchCapnwebAdmission(
	input: Omit<Parameters<typeof assertSharedRuntimeAdmission>[0], 'runtime'>,
): void {
	assertSharedRuntimeAdmission({ ...input, runtime: sharedRuntimes.workbenchCapnweb })
}

export async function installedWorkbenchCapnwebVersion(entry: string): Promise<string> {
	return installedSharedRuntimeVersion(entry, sharedRuntimes.workbenchCapnweb)
}
