import {
	formatPluginDefinitionReference,
	parsePluginDefinitionAddress,
	resolvePluginDefinitionAddress,
	type PluginDefinitionAddress,
	type PluginDefinitionTarget,
} from '@pluxel/core'
import { parsePermissionActionName } from './definition'
import type { PermissionEngine } from './token'

export type ActionIndex = Map<string, Map<string, PermissionEngine.Action>>

export function readAddress({
	definition,
	action,
}: PermissionEngine.Address): PermissionEngine.Address {
	parsePermissionActionName(action)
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

	readonly catalogRevision: number
	readonly scopes: PermissionEngine.ScopeCatalog

	constructor(catalogRevision: number, scopes: PermissionEngine.ScopeCatalog, index: ActionIndex) {
		this.catalogRevision = catalogRevision
		this.scopes = scopes
		this.#index = index
		Object.freeze(this)
	}

	action(definition: PluginDefinitionTarget, action: string): PermissionEngine.Action | undefined {
		if (definition && typeof definition === 'object') {
			const known = this.#byDefinition.get(definition as PluginDefinitionAddress)
			if (known) return known.get(action)
		}
		const canonical = resolvePluginDefinitionAddress(definition)
		const actions = this.#index.get(formatPluginDefinitionReference(canonical))
		if (actions && definition === canonical) this.#byDefinition.set(canonical, actions)
		return actions?.get(action)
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
		parsePermissionActionName(action)
		if (known) return undefined
		const canonical = parsePluginDefinitionAddress(definition)
		const actions = catalog.#index.get(formatPluginDefinitionReference(canonical))
		// Only Core-owned immutable addresses can be reused across checks on this snapshot.
		if (actions && definition === canonical) catalog.#byDefinition.set(canonical, actions)
		return actions?.get(action)
	}

	*actions(definition?: PluginDefinitionTarget): IterableIterator<PermissionEngine.Action> {
		if (definition !== undefined) {
			const canonical = resolvePluginDefinitionAddress(definition)
			yield* this.#index.get(formatPluginDefinitionReference(canonical))?.values() ?? []
			return
		}
		for (const actions of this.#index.values()) yield* actions.values()
	}
}
