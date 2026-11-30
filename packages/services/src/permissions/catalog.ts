import type { ScopeCatalog } from './scope'
import type { PermissionEngine } from './token'

export type ActionIndex = Map<string, Map<string, PermissionEngine.Action>>

export function sameAction(left: PermissionEngine.Action, right: PermissionEngine.Action): boolean {
	return left.defaultEffect === right.defaultEffect && left.description === right.description
}

export function sameActions(left: ActionIndex, right: ActionIndex): boolean {
	if (left.size !== right.size) return false
	for (const [definition, actions] of left) {
		const other = right.get(definition)
		if (actions.size !== other?.size) return false
		for (const [name, action] of actions) if (other.get(name) !== action) return false
	}
	return true
}

/** Map instances remain private to the prepared/committed directory. */
export class PermissionCatalog implements PermissionEngine.Catalog {
	readonly #index: ActionIndex

	constructor(
		readonly catalogRevision: number,
		readonly scopes: ScopeCatalog,
		index: ActionIndex,
	) {
		this.#index = index
		Object.freeze(this)
	}

	action(definitionKey: string, action: string): PermissionEngine.Action | undefined {
		return this.#index.get(definitionKey)?.get(action)
	}

	*actions(definitionKey?: string): IterableIterator<PermissionEngine.Action> {
		if (definitionKey !== undefined) {
			yield* this.#index.get(definitionKey)?.values() ?? []
			return
		}
		for (const actions of this.#index.values()) yield* actions.values()
	}
}
