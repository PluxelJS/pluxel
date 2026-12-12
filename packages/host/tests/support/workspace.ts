import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const hostPackage = new URL('../../', import.meta.url)

type Package = 'core' | 'host'

export async function linkPluxelPackages(root: string, packages: readonly Package[]) {
	const scope = join(root, 'node_modules/@pluxel')
	await mkdir(scope, { recursive: true })
	for (const name of packages) {
		await symlink(fileURLToPath(new URL(`../${name}`, hostPackage)), join(scope, name), 'dir')
	}
}

export async function createWorkspace(prefix: string, packages: readonly Package[] = []) {
	const outer = await mkdtemp(join(tmpdir(), `pluxel-host-${prefix}-`))
	const parent = join(outer, 'scope')
	const root = join(parent, 'workspace')
	try {
		await mkdir(root, { recursive: true })
		// Mirror ancestor node_modules resolution outside packages/host so tests never leave
		// packages/host/.tmp behind while keeping @pluxel/host & workspace dependencies resolvable.
		await symlink(
			fileURLToPath(new URL('node_modules', hostPackage)),
			join(outer, 'node_modules'),
			'dir',
		)
		await mkdir(join(parent, 'node_modules/@pluxel'), { recursive: true })
		await symlink(fileURLToPath(hostPackage), join(parent, 'node_modules/@pluxel/host'), 'dir')
		if (packages.length > 0) await linkPluxelPackages(root, packages)
	} catch (error) {
		await rm(outer, { recursive: true, force: true })
		throw error
	}
	return {
		root,
		[Symbol.asyncDispose]: () => rm(outer, { recursive: true, force: true }),
	}
}
