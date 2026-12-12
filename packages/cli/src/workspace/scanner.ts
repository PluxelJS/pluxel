import { dirname, relative, resolve } from 'pathe'
import { loadOfficialCapability } from '../capability-loader'

export async function scanWorkspaceDirs(root: string, base?: string) {
	const { crawlAbsoluteFiles, DEFAULT_IGNORED_DIR_NAMES } =
		await loadOfficialCapability('rolldown-workspace-fs')
	const target = base ? resolve(root, base) : root
	const files = await crawlAbsoluteFiles({
		roots: [target],
		ignoreDirNames: DEFAULT_IGNORED_DIR_NAMES,
		fileFilter: (p) => p.endsWith('package.json'),
	})
	return dedupe(
		files.map((file) => relative(root, dirname(file)).replaceAll('\\', '/')).filter(Boolean),
	)
}

function dedupe(list: string[]) {
	return [...new Set(list)].sort((a, b) => a.localeCompare(b))
}
