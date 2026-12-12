import { describe, expect, it } from 'vitest'
import type { PluginStatusEntry } from '../../src/app/plugins/pluginOverview'
import { pluginAttention, readPluginPolicyTarget } from '../../src/app/plugins/pluginOverviewModel'
import { controlCatalog, controlNode } from '../fixtures/plugin-controls'

const address = {
	definition: {
		entry: { kind: 'package-root', packageName: '@pluxel/example' },
		exportName: 'ExamplePlugin',
	},
	variant: 'default',
} as const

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
	type Entry = Pick<
		PluginStatusEntry,
		'route' | 'label' | 'issues' | 'availability' | 'desiredState' | 'lifecycleState' | 'autoStart'
	>
	function plugin(route: string, override: Partial<Entry> = {}): Entry {
		return {
			route,
			label: route,
			issues: [],
			availability: 'available',
			desiredState: 'running',
			lifecycleState: 'running',
			autoStart: true,
			...override,
		}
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
		).toMatchObject({ label: '运行异常', message: 'start_failed message' })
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
