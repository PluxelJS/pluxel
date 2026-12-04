import type { CoreFacilitiesConfig, RootContext } from './Context'
import { resolveLogTapeConfig, type ResolvedLogTapeConfig } from '../logging/config'
import type { EventsServiceConfig } from '../services/events/EventsService'
import { resolveTinyBaseOptions } from '../tinybase/options'
import type { TinyBaseOptions } from '../tinybase/types'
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

const facilityFields = new Set(['logtape', 'zenfs', 'tinybase', 'vault', 'events', 'http'])
const workerFacilityFields = new Set(['tinybase', 'vault', 'events', 'http'])
const eventFields = new Set(['captureRejections', 'errorPolicy'])

function snapshotEvents(config: EventsServiceConfig | undefined): EventsServiceConfig | undefined {
	if (config === undefined) return undefined
	assertCoreConfigObject(config, '[core.events] options', eventFields)
	const { errorPolicy, captureRejections } = config
	if (errorPolicy !== undefined && !['silent', 'log', 'throw'].includes(errorPolicy))
		throw new TypeError('[core.events] errorPolicy must be silent, log or throw')
	if (
		captureRejections !== undefined &&
		!['none', 'native-async', 'all'].includes(captureRejections)
	)
		throw new TypeError('[core.events] captureRejections must be none, native-async or all')
	return Object.freeze({ ...config })
}

type CoreStorageFactory = (root: RootContext) => CoreStorage

export type PreparedCoreFacilities = Readonly<{
	logtape?: ResolvedLogTapeConfig
	events?: EventsServiceConfig
	tinybase: Required<TinyBaseOptions>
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
		tinybase: resolveTinyBaseOptions(input.tinybase),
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

/** A Worker root owns session documents and reads deployment Vault bindings. */
export function snapshotWorkerCoreFacilitiesConfig(
	input: CoreFacilitiesConfig = {},
): PreparedCoreFacilities {
	assertCoreConfigObject(input, '[core] Worker Host facilities', workerFacilityFields)
	const vault = snapshotVaultConfig(input.vault)
	if (vault.backend === 'encrypted')
		throw new TypeError('[core.vault] Worker Host supports sealed Vaults and deployment bindings')
	return prepareFacilities(input, {
		createStorage: createMemoryStorage,
		vault,
		http: snapshotOutboundHttpOptions(input.http),
	})
}

export function assertPreparedCoreFacilities(input: PreparedCoreFacilities): void {
	if (!snapshots.has(input)) throw new TypeError('[core] expected prepared Core facilities')
}
