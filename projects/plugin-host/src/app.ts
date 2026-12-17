import * as nativeFs from 'node:fs'
import { definePluginRef } from '@pluxel/core'
import { defineApplication, plugin, type HostApplication } from '@pluxel/host'
import { resolveHostEnv } from '@pluxel/host/environment'
import { servicesPreset } from '@pluxel/services/preset'
import { permissions } from '@pluxel/services/permissions'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { listenElysia } from '@pluxel/services/elysia/node'
import { Passthrough } from '@pluxel/core/fs'
import { defineProduct } from '@pluxel/services/management/product'
import { resolve } from 'pathe'
import { BotWorkspacePlugin } from './bot-lab/BotWorkspacePlugin'
import { TelegramBotPlugin, DiscordBotPlugin, WeComBotPlugin } from './bot-lab/BotSources'
import { VaultAdminPlugin } from '@pluxel/services/plugins'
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
import { PackageManagerPlugin } from '@pluxel/plugin-package-manager'
import { PermissionsPlugin } from '@pluxel/plugin-permissions'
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
import { ReportStudioPlugin } from './showcase/ReportStudio'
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

export default defineApplication(async (startup): Promise<HostApplication> => {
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
			plugin(BotWorkspacePlugin, { autoStart: true }),
			plugin(TelegramBotPlugin, { autoStart: true }),
			plugin(DiscordBotPlugin, { autoStart: true }),
			plugin(WeComBotPlugin, { autoStart: true }),
			plugin(PackageManagerPlugin, { autoStart: true, config: { rootDir: managedPackagesRoot } }),
			plugin(PermissionsPlugin, { autoStart: true }),
			plugin(ModerationDemoPlugin, { autoStart: true }),
			plugin(ReportPermissionsShowcasePlugin, { autoStart: true }),
			plugin(BillingDemoPlugin, { autoStart: true }),
			plugin(DeployOpsDemoPlugin, { autoStart: true }),
			plugin(BotAutomationDemoPlugin, { autoStart: true }),
			plugin(KnowledgeBaseDemoPlugin, { autoStart: true }),
			plugin(SecurityAdminDemoPlugin, { autoStart: true }),
			plugin(PermissionsShowcasePlugin, { autoStart: true }),
			plugin(AuthPlugin, { autoStart: true }),
			plugin(VaultAdminPlugin, { autoStart: true }),
			plugin(MemoryCacheBackendPlugin, { autoStart: true }),
			plugin(CachePlugin, { autoStart: true }),
			plugin(OtelPlugin, {
				autoStart: true,
				config: { otlp: [], prometheus: { path: '/showcase/metrics' } },
			}),
			plugin(MemoryRatesBackendPlugin, { autoStart: true }),
			plugin(RatesPlugin, { autoStart: true }),
			plugin(RedisPlugin),
			plugin(RedisCacheBackendPlugin),
			plugin(RedisRatesBackendPlugin),
			plugin(S3Plugin, {
				autoStart: true,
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
			plugin(FontsPlugin, { autoStart: true }),
			plugin(CanvasPlugin, { autoStart: true }),
			plugin(EChartsPlugin, { autoStart: true }),
			plugin(TakumiPlugin, { autoStart: true }),
			plugin(TakumiMarkdownPlugin, { autoStart: true }),
			plugin(TypstPlugin, { autoStart: true }),
			plugin(ReportStudioPlugin, { autoStart: true }),
			plugin(ConfigPartsShowcasePlugin, {
				autoStart: true,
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
											{ target: ReportStudioPlugin, entryKey: 'studio' },
											{ target: BotWorkspacePlugin, entryKey: 'home' },
											{ target: VaultAdminPlugin, entryKey: 'overview' },
											{ target: PackageManagerPlugin, entryKey: 'marketplace' },
											{ target: PermissionsPlugin, entryKey: 'manager' },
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
