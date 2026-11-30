import type { RootContext } from '@pluxel/core'
import { defineHostService, installScopeService, type HostService } from '@pluxel/host/application'
import { requireFields, requireRecord, requireText } from './codec'
import { PermissionDirectory, type InMemoryDecision } from './directory'
import { Perm, PermissionEngine } from './token'

type PermissionsOptions =
	| { readonly mode?: 'provider'; readonly superSubjects?: never }
	| { readonly mode: 'allow-all'; readonly superSubjects?: never }
	| { readonly mode: 'default-effect'; readonly superSubjects?: readonly string[] }

/** Install one permission directory. The default mode requires an engine provided by a Plugin. */
export function permissions(options: PermissionsOptions = {}): HostService {
	requireRecord(options, 'Permission options')
	const mode = options.mode === undefined ? 'provider' : options.mode
	let inMemory: InMemoryDecision | undefined
	switch (mode) {
		case 'provider':
			requireFields(options, ['mode'], 'permission options')
			break
		case 'allow-all':
			requireFields(options, ['mode'], 'permission options')
			inMemory = () => true
			break
		case 'default-effect': {
			requireFields(options, ['mode', 'superSubjects'], 'permission options')
			const configured = options.superSubjects
			if (configured !== undefined && !Array.isArray(configured)) {
				throw new TypeError('Permission superSubjects must be an array')
			}
			const superSubjects = new Set(
				Array.from(configured ?? [], (value) => requireText(value, 'Super subject')),
			)
			inMemory = (subjectKey, action) =>
				action.defaultEffect === 'allow' || superSubjects.has(subjectKey)
			break
		}
		default:
			throw new TypeError('Permission mode must be provider, allow-all, or default-effect')
	}
	const directories = new WeakMap<RootContext, PermissionDirectory>()
	const directoryFor = (root: RootContext) => {
		let directory = directories.get(root)
		if (!directory) {
			directory = new PermissionDirectory(inMemory)
			directories.set(root, directory)
		}
		return directory
	}
	return defineHostService({
		name: 'Permissions',
		provides: [
			installScopeService(Perm, {
				access: 'all',
				create: (ctx) => directoryFor(ctx.root).perm(ctx),
			}),
			...(mode === 'provider'
				? [
						installScopeService(PermissionEngine, {
							access: 'owner',
							create: (ctx) => directoryFor(ctx.root).engine(ctx),
						}),
					]
				: []),
		],
		lifecycle: (root) => directoryFor(root).lifecycleHooks,
	})
}
