import { pluginDefinitionAddressEqual, pluginNodeAddressEqual } from '@pluxel/core'
import {
	HOST_GRAPH_POLICY_FIELDS,
	HOST_POLICY_FIELDS,
	type HostDependencyOverrideChoice,
	type HostGraphPolicySnapshot,
	type HostPolicyField,
	type HostPolicyInput,
	type HostProviderDefault,
} from './policy'

// Both snapshots use canonical key order. An absent field and an explicit [] can differ.
function sameEntries<T>(
	left: readonly T[] | undefined,
	right: readonly T[] | undefined,
	equals: (a: T, b: T) => boolean,
): boolean {
	if (left === right) return true
	if (!left || !right || left.length !== right.length) return false
	for (let i = 0; i < left.length; i++) if (!equals(left[i]!, right[i]!)) return false
	return true
}

function sameDefault(a: HostProviderDefault, b: HostProviderDefault): boolean {
	return (
		pluginDefinitionAddressEqual(a.token, b.token) && pluginNodeAddressEqual(a.provider, b.provider)
	)
}

function sameOverride(a: HostDependencyOverrideChoice, b: HostDependencyOverrideChoice): boolean {
	return (
		pluginNodeAddressEqual(a.consumer, b.consumer) &&
		pluginDefinitionAddressEqual(a.requirement, b.requirement) &&
		(a.provider === b.provider ||
			(a.provider !== null &&
				b.provider !== null &&
				pluginNodeAddressEqual(a.provider, b.provider)))
	)
}

export function hostGraphPolicyEqual(
	left: HostGraphPolicySnapshot,
	right: HostGraphPolicySnapshot,
	field?: keyof HostGraphPolicySnapshot,
): boolean {
	if (left === right) return true
	switch (field) {
		case 'autoStart':
		case 'forks':
			return sameEntries(left[field], right[field], pluginNodeAddressEqual)
		case 'providerDefaults':
			return sameEntries(left[field], right[field], sameDefault)
		case 'dependencyOverrides':
			return sameEntries(left[field], right[field], sameOverride)
		case undefined:
			return HOST_GRAPH_POLICY_FIELDS.every((key) => hostGraphPolicyEqual(left, right, key))
	}
}

export function hostPolicyInputEqual(
	left: HostPolicyInput,
	right: HostPolicyInput,
	field?: HostPolicyField,
): boolean {
	if (left === right) return true
	switch (field) {
		case 'autoStart':
			return sameEntries(
				left[field],
				right[field],
				(a, b) => a.autoStart === b.autoStart && pluginNodeAddressEqual(a.node, b.node),
			)
		case 'forks':
			return sameEntries(
				left[field],
				right[field],
				(a, b) => a.deploy === b.deploy && pluginNodeAddressEqual(a.node, b.node),
			)
		case 'providerDefaults':
			return sameEntries(left[field], right[field], sameDefault)
		case 'dependencyOverrides':
			return sameEntries(left[field], right[field], sameOverride)
		case undefined:
			return HOST_POLICY_FIELDS.every((key) => hostPolicyInputEqual(left, right, key))
		default:
			return left[field] === right[field]
	}
}

export function changedPolicyFields(
	left: HostPolicyInput,
	right: HostPolicyInput,
): readonly HostPolicyField[] {
	return Object.freeze(
		HOST_POLICY_FIELDS.filter((field) => !hostPolicyInputEqual(left, right, field)),
	)
}
