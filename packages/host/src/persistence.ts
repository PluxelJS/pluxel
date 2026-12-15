import type { HostPersistenceRetention } from '@pluxel/core/host'

export type { HostPersistenceRetention } from '@pluxel/core/host'

export type HostPersistenceResult =
	| Readonly<{ status: 'unchanged' }>
	| Readonly<{ status: 'confirmed'; retention: HostPersistenceRetention }>
	| Readonly<{ status: 'unknown' }>
