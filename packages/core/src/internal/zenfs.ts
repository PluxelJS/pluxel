import type { CoreFacilitiesConfig } from '../context/Context'
import { snapshotCoreFacilities, type PreparedCoreFacilities } from '../context/core-facilities'
import { FsService, snapshotZenFsConfig } from '../fs/service'

/** Prepare file-backed facilities for a Host that supplies ZenFS. */
export function snapshotZenFsCoreFacilitiesConfig(
	input: CoreFacilitiesConfig = {},
): PreparedCoreFacilities {
	return snapshotCoreFacilities(input, (zenfs) => {
		const config = snapshotZenFsConfig(zenfs === undefined ? {} : zenfs)
		return (root) => {
			const files = new FsService(root, config)
			return { documents: files, files }
		}
	})
}
