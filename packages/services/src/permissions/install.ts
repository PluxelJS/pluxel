import type { RootContext } from '@pluxel/core'
import {
	defineHostService,
	installOwnerViewService,
	type HostService,
} from '@pluxel/host/application'
import { requireFields, requireRecord, requireText } from './codec'
import { scopeIdentity } from './definition'
import { PermissionDirectory, type InMemoryDecision } from './directory'
import { Perm, PermissionEngine } from './token'

export type PermissionsOptions = { readonly scopes?: readonly Perm.Scope<any>[] } & (
	| { readonly mode?: 'provider'; readonly allowSubjects?: never }
	| { readonly mode: 'allow-all'; readonly allowSubjects?: never }
	| { readonly mode: 'default-effect'; readonly allowSubjects?: readonly string[] }
)

/** Install one permission directory. The default mode requires an engine provided by a Plugin. */
export function permissions(options: PermissionsOptions = {}): HostService {
	requireRecord(options, 'Permission options')
	const mode = options.mode === undefined ? 'provider' : options.mode
	let inMemory: InMemoryDecision | undefined
	switch (mode) {
		case 'provider':
			requireFields(options, ['mode', 'scopes'], 'permission options')
			break
		case 'allow-all':
			requireFields(options, ['mode', 'scopes'], 'permission options')
			inMemory = () => true
			break
		case 'default-effect': {
			requireFields(options, ['mode', 'scopes', 'allowSubjects'], 'permission options')
			const configured = options.allowSubjects
			if (configured !== undefined && !Array.isArray(configured)) {
				throw new TypeError('Permission allowSubjects must be an array')
			}
			const allowSubjects = new Set(
				Array.from(configured ?? [], (value) => requireText(value, 'Allow subject')),
			)
			inMemory = (subjectKey, action) =>
				action.defaultEffect === 'allow' || allowSubjects.has(subjectKey)
			break
		}
		default:
			throw new TypeError('Permission mode must be provider, allow-all, or default-effect')
	}
	const scopes = options.scopes === undefined ? [] : options.scopes
	if (!Array.isArray(scopes)) throw new TypeError('Permission scopes must be an array')
	const rootScopes = Array.from(scopes)
	const scopeIds = new Set<string>()
	for (const scope of rootScopes) {
		if (scopeIdentity(scope).definition) {
			throw new TypeError(`Host permission scope ${scope.key} must use defineRootPermissionScope`)
		}
		if (scopeIds.has(scope.scopeId)) {
			throw new TypeError(`Duplicate Host permission scope: ${scope.scopeId}`)
		}
		scopeIds.add(scope.scopeId)
	}
	const directories = new WeakMap<RootContext, PermissionDirectory>()
	const directoryFor = (root: RootContext) => {
		let directory = directories.get(root)
		if (!directory) {
			directory = new PermissionDirectory(inMemory, rootScopes)
			directories.set(root, directory)
		}
		return directory
	}
	return defineHostService({
		name: 'Permissions',
		provides: [
			installOwnerViewService(Perm, {
				access: 'owner',
				createRoot: (root) => directoryFor(root),
				createView: (directory, owner) => directory.perm(owner),
			}),
			...(mode === 'provider'
				? [
						installOwnerViewService(PermissionEngine, {
							access: 'owner',
							createRoot: (root) => directoryFor(root),
							createView: (directory, owner) => directory.engine(owner),
						}),
					]
				: []),
		],
		lifecycle: (root) => directoryFor(root).lifecycleHooks,
	})
}
