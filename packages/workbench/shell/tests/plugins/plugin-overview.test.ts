import type { PluginStatusSnapshot } from '@pluxel/services/management/client'
import { describe, expect, it } from 'vitest'
import {
	findPluginByRoute,
	pluginAttention,
	readPluginPolicyTarget,
} from '../../src/app/plugins/pluginOverviewModel'
import { controlCatalog, controlNode, controlStatus } from '../fixtures/plugin-controls'

const address = {
	definition: {
		entry: { kind: 'package-root', packageName: '@pluxel/example' },
		exportName: 'ExamplePlugin',
	},
	variant: 'default',
} as const

it('resolves the exact fork from the current catalog after a status refresh or withdrawal', () => {
	const node = controlNode('Storage')
	const base = controlStatus(node)
	const fork = controlStatus({ ...node, variant: 'fork', forkId: 'qa' })
	const first = controlCatalog([base, fork])
	expect(findPluginByRoute(first, fork.route)).toBe(fork)
	const stopped = { ...fork, lifecycleState: 'stopped' as const }
	expect(findPluginByRoute(controlCatalog([base, stopped]), fork.route)).toBe(stopped)
	expect(findPluginByRoute(controlCatalog([base]), fork.route)).toBeUndefined()
	expect(findPluginByRoute(first, base.route)).toBe(base)
})

it('locks only the addressed policy target and applies node modes to absent choices', () => {
	const other = controlNode('Other')
	const policy = {
		...controlCatalog().policy,
		providerDefaultsSource: 'declared',
		nodeModes: [{ node: other, mode: 'declared-only' }],
		selections: [
			{
				target: {
					field: 'dependencyOverrides',
					consumer: address,
					requirement: other.definition,
				},
				mode: 'declared-first',
				source: 'declared',
				shadowed: true,
			},
		],
	} as const
	expect(readPluginPolicyTarget(policy, 'providerDefaults')?.canWrite).toBe(false)
	expect(readPluginPolicyTarget(policy, { field: 'autoStart', node: address })?.canWrite).toBe(true)
	expect(readPluginPolicyTarget(policy, { field: 'autoStart', node: other })).toEqual({
		mode: 'declared-only',
		source: 'default',
		shadowed: false,
		canWrite: false,
	})
	expect(
		readPluginPolicyTarget(policy, {
			field: 'dependencyOverrides',
			consumer: address,
			requirement: other.definition,
		}),
	).toMatchObject({ source: 'declared', shadowed: true, canWrite: false })
	expect(
		readPluginPolicyTarget(policy, {
			field: 'dependencyOverrides',
			consumer: address,
			requirement: address.definition,
		})?.canWrite,
	).toBe(true)
	expect(
		readPluginPolicyTarget({ ...policy, readonly: true }, { field: 'autoStart', node: address })
			?.canWrite,
	).toBe(false)
	expect(readPluginPolicyTarget(undefined, 'providerDefaults')).toBeUndefined()
})

describe('pluginAttention', () => {
	function plugin(
		name: string,
		override: Partial<PluginStatusSnapshot> = {},
	): PluginStatusSnapshot {
		return { ...controlStatus(controlNode(name)), ...override }
	}

	it('ranks lifecycle failures, unavailability, binding issues and pending starts', () => {
		const issue = (code: string) => ({ id: code, code, message: `${code} message` }) as never
		expect(
			pluginAttention(
				plugin('a', { lifecycleState: 'running', issues: [issue('attachment_setup_failed')] }),
			),
		).toMatchObject({
			tone: 'error',
			label: '接入异常',
			message: 'attachment_setup_failed message',
		})
		expect(pluginAttention(plugin('a', { issues: [issue('dependency_blocked')] }))).toMatchObject({
			tone: 'error',
			label: '依赖阻塞',
		})
		expect(
			pluginAttention(
				plugin('a', { issues: [issue('provider_unavailable'), issue('start_failed')] }),
			),
		).toMatchObject({ label: '启动失败', message: 'start_failed message' })
		expect(pluginAttention(plugin('a', { availability: 'unavailable' }))).toMatchObject({
			label: '不可用',
			message: null,
		})
		expect(pluginAttention(plugin('a', { issues: [issue('provider_unavailable')] }))).toMatchObject(
			{
				label: '装配问题',
			},
		)
		expect(pluginAttention(plugin('a', { lifecycleState: 'stopped' }))).toMatchObject({
			tone: 'pending',
			label: '等待启动',
		})
		expect(
			pluginAttention(plugin('a', { desiredState: 'stopped', lifecycleState: 'stopped' })),
		).toBeNull()
		expect(pluginAttention(plugin('a'))).toBeNull()
	})
})
