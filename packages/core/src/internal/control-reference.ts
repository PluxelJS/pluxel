import type { ServiceAccess, ServiceDefinition, ServiceRef } from '@pluxel/context'
import { __defineServiceRef, createServiceDefinition } from '../services/definition'
import { parsePluginControlDescriptor, parseServiceControlDescriptor } from './control-manifest'
import {
	createPluginControlDescriptor,
	type AnyPluginControlForkTarget,
	type AnyPluginDescriptor,
	type PluginControlForkTarget,
	type PluginControlTypesOf,
	type PluginDescriptor,
} from './plugin-target-store'

export type {
	AnyPluginControlForkTarget,
	AnyPluginDescriptor,
	PluginControlForkTarget,
	PluginDescriptor,
}

export type PluginControlTargetBase = AnyPluginDescriptor | AnyPluginControlForkTarget

export type PluginControlConfigInput<T extends PluginControlTargetBase> =
	PluginControlTypesOf<T>['input']
export type PluginControlConfigOutput<T extends PluginControlTargetBase> =
	PluginControlTypesOf<T>['output']
export type PluginControlInstance<T extends PluginControlTargetBase> =
	PluginControlTypesOf<T>['instance']

/** Framework binding for the verified control-module template. Never loads a Plugin. */
export function createPluginControlReference(data: unknown): PluginDescriptor {
	const descriptor = parsePluginControlDescriptor(data)
	return createPluginControlDescriptor(descriptor)
}

/** Required service reference reconstructed with the receiver's native Context registry. */
export function createServiceControlReference(
	data: unknown,
): ServiceDefinition<unknown, ServiceAccess> {
	const descriptor = parseServiceControlDescriptor(data)
	return createServiceDefinition({
		definition: descriptor.definition,
		contract: descriptor.contract,
		access: descriptor.access,
	})
}

/** Optional lookup retains the same verified service identity and contract as its required form. */
export function createServiceControlRef(data: unknown): ServiceRef<unknown, ServiceAccess> {
	const descriptor = parseServiceControlDescriptor(data)
	return __defineServiceRef({
		format: 1,
		definition: descriptor.definition,
		contract: descriptor.contract,
		access: descriptor.access,
	})
}
