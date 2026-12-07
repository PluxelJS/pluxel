import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	type PluginDefinitionAddress,
} from '@pluxel/core'
import { isActionName } from './definition'
import type { ScopeCatalog } from './scope'
import type { PermissionEngine } from './token'

export type ActionIndex = Map<string, Map<string, PermissionEngine.Action>>

export function readAddress({
	definition,
	action,
}: PermissionEngine.Address): PermissionEngine.Address {
	if (!isActionName(action)) throw new TypeError('Invalid permission action')
	return { definition: parsePluginDefinitionAddress(definition), action }
}

function sameScopes(
	left: readonly string[] | undefined,
	right: readonly string[] | undefined,
): boolean {
	if (left === right) return true
	if (!left || !right || left.length !== right.length) return false
	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index]) return false
	}
	return true
}

export function sameAction(left: PermissionEngine.Action, right: PermissionEngine.Action): boolean {
	return (
		left.defaultEffect === right.defaultEffect &&
		left.label === right.label &&
		left.description === right.description &&
		sameScopes(left.scopes, right.scopes)
	)
}

export function sameActions(left: ActionIndex, right: ActionIndex): boolean {
	if (left.size !== right.size) return false
	for (const [definition, actions] of left) {
		const other = right.get(definition)
		if (actions === other) continue
		if (actions.size !== other?.size) return false
		for (const [name, action] of actions) if (other.get(name) !== action) return false
	}
	return true
}

/** Map instances remain private to the prepared/committed directory. */
export class PermissionCatalog implements PermissionEngine.Catalog {
	readonly #index: ActionIndex
	readonly #byDefinition = new WeakMap<
		PluginDefinitionAddress,
		Map<string, PermissionEngine.Action>
	>()
	readonly #resolvedTargets = new WeakMap<object, PermissionEngine.Action | null>()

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

	static knownActions(
		catalog: PermissionCatalog,
		definition: PluginDefinitionAddress,
	): ReadonlyMap<string, PermissionEngine.Action> | undefined {
		return catalog.#byDefinition.get(definition)
	}

	static lookupTarget(
		catalog: PermissionCatalog,
		target: object,
	): PermissionEngine.Action | null | undefined {
		return catalog.#resolvedTargets.get(target)
	}

	static cacheTarget(
		catalog: PermissionCatalog,
		target: object,
		definitionKey: string,
		actionName: string,
	): PermissionEngine.Action | undefined {
		const resolved = catalog.#index.get(definitionKey)?.get(actionName) ?? null
		catalog.#resolvedTargets.set(target, resolved)
		return resolved ?? undefined
	}

	static resolve(
		catalog: PermissionCatalog,
		{ definition, action }: PermissionEngine.Address,
	): PermissionEngine.Action | undefined {
		const known = catalog.#byDefinition.get(definition)
		const hit = known?.get(action)
		if (hit) return hit
		if (!isActionName(action)) throw new TypeError('Invalid permission action')
		if (known) return undefined
		const canonical = parsePluginDefinitionAddress(definition)
		const actions = catalog.#index.get(formatPluginDefinitionReference(canonical))
		// Only Core-owned immutable addresses can be reused across checks on this snapshot.
		if (actions && definition === canonical) catalog.#byDefinition.set(canonical, actions)
		return actions?.get(action)
	}

	*actions(definitionKey?: string): IterableIterator<PermissionEngine.Action> {
		if (definitionKey !== undefined) {
			yield* this.#index.get(definitionKey)?.values() ?? []
			return
		}
		for (const actions of this.#index.values()) yield* actions.values()
	}
}
