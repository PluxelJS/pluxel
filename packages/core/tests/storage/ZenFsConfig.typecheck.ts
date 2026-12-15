import { InMemory, Passthrough, type ZenFsConfig, type BackendConfiguration } from '../../src/fs'
import type { CoreHostConfig } from '../../src/host'
import { snapshotZenFsConfig } from '../../src/fs/config'
import * as fs from 'node:fs'

const native = { backend: Passthrough, fs, prefix: '/data' } satisfies BackendConfiguration<
	typeof Passthrough
>
const composed = {
	mounts: { '/': native, '/tmp': InMemory },
	durableMounts: ['/'],
} satisfies ZenFsConfig
const core = { zenfs: composed } satisfies CoreHostConfig
void core

const prepared = snapshotZenFsConfig(composed)
const configured = { zenfs: prepared } satisfies CoreHostConfig
const exact = { mounts: { '/': native } } satisfies ZenFsConfig<{ '/': typeof Passthrough }>
void [configured, exact]
// @ts-expect-error A declaration snapshot has an immutable mount table.
prepared.mounts['/'] = InMemory
// @ts-expect-error Durable mount declarations are immutable in a snapshot.
prepared.durableMounts.push('/')

const missing: ZenFsConfig<{ '/': typeof Passthrough }> = {
	// @ts-expect-error Native Passthrough options remain precise when its backend type is known.
	mounts: { '/': { backend: Passthrough } },
}
// @ts-expect-error Global ZenFS configuration cannot mutate policy for other Core instances.
const globalPolicy: ZenFsConfig = { disableAccessChecks: true }
// @ts-expect-error Backend options belong to a native mount declaration.
const old: ZenFsConfig = { backend: InMemory }
void [missing, globalPolicy, old]
