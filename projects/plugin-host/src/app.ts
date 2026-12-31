import * as nativeFs from 'node:fs'
import { resolve } from 'node:path'
import { definePluginRef } from '@pluxel/core'
import { defineHostApplication, plugin, type HostApplication } from '@pluxel/host'
import { resolveHostEnv } from '@pluxel/host/environment'
import { servicesPreset } from '@pluxel/services/preset'
import { permissions } from '@pluxel/services/permissions'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { listenElysia } from '@pluxel/services/elysia/node'
import { Passthrough } from '@pluxel/core/fs'
import { defineProduct } from '@pluxel/services/management/product'
import {
	BotWorkspacePlugin,
	type BotWorkspacePlugin as BotWorkspacePluginType,
} from './bot-lab/BotWorkspacePlugin'
import { TelegramBotPlugin, DiscordBotPlugin, WeComBotPlugin } from './bot-lab/BotSources'
import {
	VaultAdminPlugin,
	type VaultAdminPlugin as VaultAdminPluginType,
} from '@pluxel/services/plugins'
import { AuthPlugin } from '@pluxel/plugin-auth'
import {
	type Cache,
	type CacheBackend,
	CachePlugin,
	MemoryCacheBackendPlugin,
} from '@pluxel/plugin-cache'
import { CanvasPlugin } from '@pluxel/plugin-canvas'
import { EChartsPlugin } from '@pluxel/plugin-echarts'
import { FontsPlugin } from '@pluxel/plugin-fonts'
import { OtelPlugin } from '@pluxel/plugin-otel'
import {
	PackageManagerPlugin,
	type PackageManagerPlugin as PackageManagerPluginType,
} from '@pluxel/plugin-package-manager'
import {
	PermissionsPlugin,
	type PermissionsPlugin as PermissionsPluginType,
} from '@pluxel/plugin-permissions'
import {
	MemoryRatesBackendPlugin,
	type Rates,
	type RatesBackend,
	RatesPlugin,
} from '@pluxel/plugin-rates'
import { RedisCacheBackendPlugin, RedisPlugin, RedisRatesBackendPlugin } from '@pluxel/plugin-redis'
import { type S3, S3Plugin } from '@pluxel/plugin-storage'
import { TakumiPlugin } from '@pluxel/plugin-takumi'
import { TakumiMarkdownPlugin } from '@pluxel/plugin-takumi-markdown'
import { TypstPlugin } from '@pluxel/plugin-typst'
import {
	ReportStudioPlugin,
	type ReportStudioPlugin as ReportStudioPluginType,
} from './showcase/ReportStudio'
import { ConfigPartsShowcasePlugin } from './showcase/ConfigPartsShowcasePlugin'
import {
	BillingDemoPlugin,
	BotAutomationDemoPlugin,
	DeployOpsDemoPlugin,
	KnowledgeBaseDemoPlugin,
	ModerationDemoPlugin,
	PermissionsShowcasePlugin,
	ReportPermissionsShowcasePlugin,
	SecurityAdminDemoPlugin,
} from './showcase/PermissionsShowcasePlugin'

export const product = defineProduct({
	displayName: 'Pluxel Architecture Lab',
	publisher: 'PluxelJS',
	copyright: 'Runnable architecture showcase and official plugin host',
})

const CacheRef = definePluginRef<Cache>()
const CacheBackendRef = definePluginRef<CacheBackend>()
const RatesRef = definePluginRef<Rates>()
const RatesBackendRef = definePluginRef<RatesBackend>()
const S3Ref = definePluginRef<S3>()
const ReportStudioRef = definePluginRef<ReportStudioPluginType>()
const BotWorkspaceRef = definePluginRef<BotWorkspacePluginType>()
const VaultAdminRef = definePluginRef<VaultAdminPluginType>()
const PackageManagerRef = definePluginRef<PackageManagerPluginType>()
const PermissionsRef = definePluginRef<PermissionsPluginType>()

export default defineHostApplication(async (startup): Promise<HostApplication> => {
	const environment = resolveHostEnv(startup.env)
	const dataRoot = resolve(startup.deployment?.root ?? startup.root, environment.dataRoot)
	const managedPackagesRoot = resolve(dataRoot, 'managed-plugins')
	const prefix = resolve(dataRoot, 'fs')
	const sqliteRoot = resolve(dataRoot, 'sqlite')
	const localStorageRoot = resolve(dataRoot, 'showcase/s3')
	const workbench = environment.workbench ?? startup.deployment?.variant !== 'headless'
	if (!startup.validateOnly) {
		await nativeFs.promises.mkdir(prefix, { recursive: true })
		await nativeFs.promises.mkdir(sqliteRoot, { recursive: true })
	}
	return {
		name: 'pluxel-architecture-lab',
		plugins: [
			BotWorkspacePlugin,
			TelegramBotPlugin,
			DiscordBotPlugin,
			WeComBotPlugin,
			plugin(PackageManagerPlugin, { config: { rootDir: managedPackagesRoot } }),
			PermissionsPlugin,
			ModerationDemoPlugin,
			ReportPermissionsShowcasePlugin,
			BillingDemoPlugin,
			DeployOpsDemoPlugin,
			BotAutomationDemoPlugin,
			KnowledgeBaseDemoPlugin,
			SecurityAdminDemoPlugin,
			PermissionsShowcasePlugin,
			AuthPlugin,
			VaultAdminPlugin,
			MemoryCacheBackendPlugin,
			CachePlugin,
			plugin(OtelPlugin, {
				config: { otlp: [], prometheus: { path: '/showcase/metrics' } },
			}),
			MemoryRatesBackendPlugin,
			RatesPlugin,
			plugin(RedisPlugin, { autoStart: false }),
			plugin(RedisCacheBackendPlugin, { autoStart: false }),
			plugin(RedisRatesBackendPlugin, { autoStart: false }),
			plugin(S3Plugin, {
				config: {
					buckets: {
						drafts: {
							backend: {
								type: 'local',
								rootDir: localStorageRoot,
								bucketName: 'draft-previews',
								syncWrites: true,
							},
						},
						releases: {
							backend: {
								type: 'local',
								rootDir: localStorageRoot,
								bucketName: 'released-reports',
								syncWrites: true,
							},
						},
					},
				},
			}),
			FontsPlugin,
			CanvasPlugin,
			EChartsPlugin,
			TakumiPlugin,
			TakumiMarkdownPlugin,
			TypstPlugin,
			ReportStudioPlugin,
			plugin(ConfigPartsShowcasePlugin, {
				config: {
					cache: { ttlSeconds: 120 },
					ingress: {
						webhook: { endpoint: 'https://hooks.pluxel.local/v1/events' },
					},
				},
			}),
		],
		sources: [
			{
				directory: resolve(managedPackagesRoot, 'entries'),
				include: ['*.mjs'],
			},
		],
		services: startup.validateOnly
			? []
			: [
					sqlite(libsql({ directory: sqliteRoot })),
					permissions(),
					...(await servicesPreset(startup, {
						product,
						workbench: workbench
							? {
									service: {
										initialShortcuts: [
											{ target: ReportStudioRef.nodeAddress(), entryKey: 'studio' },
											{ target: BotWorkspaceRef.nodeAddress(), entryKey: 'home' },
											{ target: VaultAdminRef.nodeAddress(), entryKey: 'overview' },
											{ target: PackageManagerRef.nodeAddress(), entryKey: 'marketplace' },
											{ target: PermissionsRef.nodeAddress(), entryKey: 'manager' },
										],
									},
								}
							: false,
					})),
				],
		async launch({ host }) {
			await listenElysia(host, {
				hostname: environment.hostBind,
				port: environment.hostPort,
				publicOrigin: environment.publicOrigin,
				publicDir: resolve(startup.deployment?.root ?? startup.root, 'public'),
			})
		},
		config: { mode: 'saved-first' },
		policy: {
			defaultAutoStart: true,
			startTimeoutMs: 30_000,
			modes: { autoStart: 'saved-first', providerDefaults: 'saved-first' },
			providerDefaults: [
				{ token: CacheRef, provider: CachePlugin },
				{ token: CacheBackendRef, provider: MemoryCacheBackendPlugin },
				{ token: RatesRef, provider: RatesPlugin },
				{ token: RatesBackendRef, provider: MemoryRatesBackendPlugin },
				{ token: S3Ref, provider: S3Plugin },
			],
		},
		coreConfig: {
			vault: { backend: 'encrypted', deployIdentity: startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY },
			logtape: {},
			zenfs: {
				mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
				durableMounts: ['/'],
			},
		},
	}
})
