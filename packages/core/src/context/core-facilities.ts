import type { CoreFacilitiesConfig, RootContext } from './Context'
import { resolveLogTapeConfig, type ResolvedLogTapeConfig } from '../logging/config'
import { assertEventsConfig } from '../services/events/options'
import type { EventsServiceConfig } from '../services/events/EventsService'
import { resolveStateOptions } from '../state/options'
import type { StateOptions } from '../state/types'
import { snapshotVaultConfig } from '../vault/options'
import type { VaultServiceConfig } from '../vault/types'
import { assertCoreConfigObject } from './core-config-object'
import {
	snapshotOutboundHttpOptions,
	type ProxyDispatcherFactory,
	type ResolvedOutboundHttpOptions,
} from '../http/options'
import type { CoreStorage } from '../storage/documents'
import { createMemoryStorage } from '../storage/memory'

const facilityFields = new Set(['logtape', 'zenfs', 'state', 'vault', 'events', 'http'])
const workerFacilityFields = new Set(['state', 'vault', 'events', 'http'])

function snapshotEvents(config: EventsServiceConfig | undefined): EventsServiceConfig | undefined {
	if (config === undefined) return undefined
	assertEventsConfig(config)
	return Object.freeze({ ...config })
}

type CoreStorageFactory = (root: RootContext) => CoreStorage

export type PreparedCoreFacilities = Readonly<{
	logtape?: ResolvedLogTapeConfig
	events?: EventsServiceConfig
	state: Required<StateOptions>
	createStorage: CoreStorageFactory
	vault: Readonly<VaultServiceConfig>
	http: ResolvedOutboundHttpOptions
}>

const snapshots = new WeakSet<PreparedCoreFacilities>()

function prepareFacilities(
	input: CoreFacilitiesConfig,
	resolved: Pick<PreparedCoreFacilities, 'createStorage' | 'vault' | 'http'>,
): PreparedCoreFacilities {
	const snapshot = Object.freeze({
		logtape: resolveLogTapeConfig(input.logtape),
		events: snapshotEvents(input.events),
		state: resolveStateOptions(input.state),
		...resolved,
	})
	snapshots.add(snapshot)
	return snapshot
}

/** Validate and capture fixed Core inputs without opening backends or invoking factories. */
export function snapshotCoreFacilities(
	input: CoreFacilitiesConfig,
	prepareStorage: (input: CoreFacilitiesConfig['zenfs']) => CoreStorageFactory,
	createProxyDispatcher: ProxyDispatcherFactory | undefined,
): PreparedCoreFacilities {
	assertCoreConfigObject(input, '[core] facilities', facilityFields)
	return prepareFacilities(input, {
		createStorage: prepareStorage(input.zenfs),
		vault: snapshotVaultConfig(input.vault),
		http: snapshotOutboundHttpOptions(input.http, { createDispatcher: createProxyDispatcher }),
	})
}

/** A Worker root uses the supplied document adapter or owns session documents. */
export function snapshotWorkerCoreFacilitiesConfig(
	input: CoreFacilitiesConfig = {},
	documents?: CoreStorage['documents'],
): PreparedCoreFacilities {
	assertCoreConfigObject(input, '[core] Worker Host facilities', workerFacilityFields)
	const vault = snapshotVaultConfig(input.vault)
	if (vault.backend === 'encrypted')
		throw new TypeError('[core.vault] Worker Host supports sealed Vaults and deployment bindings')
	return prepareFacilities(input, {
		createStorage: documents ? () => ({ documents }) : createMemoryStorage,
		vault,
		http: snapshotOutboundHttpOptions(input.http),
	})
}

export function assertPreparedCoreFacilities(input: PreparedCoreFacilities): void {
	if (!snapshots.has(input)) throw new TypeError('[core] expected prepared Core facilities')
}
