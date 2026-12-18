import { resolvePluginDefinitionAddress, resolvePluginNodeAddress } from '@pluxel/core'
import { Cache, CacheBackend, CachePlugin, MemoryCacheBackendPlugin } from '@pluxel/plugin-cache'
import { MemoryRatesBackendPlugin, Rates, RatesBackend, RatesPlugin } from '@pluxel/plugin-rates'
import { RedisCacheBackendPlugin, RedisPlugin, RedisRatesBackendPlugin } from '@pluxel/plugin-redis'
import { S3, S3Plugin } from '@pluxel/plugin-storage'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import application from '../app'
import { ReportStudioPlugin } from './ReportStudio'

let declaration: Awaited<ReturnType<typeof application>>
beforeAll(async () => {
	const root = await mkdtemp(join(tmpdir(), 'pluxel-showcase-catalog-'))
	try {
		declaration = await application({
			root,
			mode: 'test',
			env: { PLUXEL_WORKBENCH: 'false', PLUXEL_DATA_ROOT: root },
			bindings: {},
		})
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

function matchPluginEntry(
	entry: NonNullable<typeof declaration.plugins>[number],
	target: unknown,
): boolean {
	return (
		entry === target ||
		(typeof entry === 'object' && entry !== null && 'plugin' in entry && entry.plugin === target)
	)
}

describe('plugin-host catalog', () => {
	it('selects safe in-memory implementations without auto-starting Redis', () => {
		expect(declaration.policy?.defaultAutoStart).toBe(true)
		for (const target of [RedisPlugin, RedisCacheBackendPlugin, RedisRatesBackendPlugin]) {
			const entry = declaration.plugins?.find((candidate) => matchPluginEntry(candidate, target))
			expect(entry).toMatchObject({ plugin: target, autoStart: false })
		}
		const defaults = declaration.policy?.providerDefaults?.map(({ token, provider }) => ({
			token: resolvePluginDefinitionAddress(token),
			provider: resolvePluginNodeAddress(provider),
		}))
		expect(defaults).toEqual(
			expect.arrayContaining([
				{ token: Cache.definitionAddress(), provider: CachePlugin.nodeAddress() },
				{
					token: CacheBackend.definitionAddress(),
					provider: MemoryCacheBackendPlugin.nodeAddress(),
				},
				{ token: Rates.definitionAddress(), provider: RatesPlugin.nodeAddress() },
				{
					token: RatesBackend.definitionAddress(),
					provider: MemoryRatesBackendPlugin.nodeAddress(),
				},
			]),
		)
	})

	it('prepares one S3 provider with isolated draft and release buckets', () => {
		const defaults = declaration.policy?.providerDefaults?.map(({ token, provider }) => ({
			token: resolvePluginDefinitionAddress(token),
			provider: resolvePluginNodeAddress(provider),
		}))
		expect(defaults).toContainEqual({
			token: S3.definitionAddress(),
			provider: S3Plugin.nodeAddress(),
		})
		const s3 = declaration.plugins?.filter((entry) => matchPluginEntry(entry, S3Plugin))
		expect(s3).toHaveLength(1)
		expect(s3?.[0]).toMatchObject({
			plugin: S3Plugin,
			config: {
				buckets: {
					drafts: { backend: { bucketName: 'draft-previews' } },
					releases: { backend: { bucketName: 'released-reports' } },
				},
			},
		})
		expect(
			s3?.[0] && typeof s3[0] === 'object' && 'autoStart' in s3[0] ? s3[0].autoStart : undefined,
		).toBeUndefined()
		expect(
			declaration.plugins?.filter((entry) => matchPluginEntry(entry, ReportStudioPlugin)),
		).toEqual([ReportStudioPlugin])
	})
})
