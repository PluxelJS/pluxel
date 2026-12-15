import type { PluginNodeAddress } from '@pluxel/core'
import type { PluginStatusSnapshot } from '@pluxel/services/management/client'
import { describe, expect, it } from 'vitest'
import {
	DEFAULT_STATUS_FILTER,
	matchesPluginSearch,
} from '../../../src/app/plugins/catalog/filterModel'
import { parseSearchTokens } from '../../../src/app/plugins/catalog/searchTokens'
import { describePluginControl } from '../../../src/app/plugins/detail/controls/pluginControlModel'
import { buildOverview } from '../../../src/app/plugins/catalog/catalogOverview'
import { controlCatalog } from '../../fixtures/plugin-controls'
import { mapPresetToOpsFilter } from '../../../src/app/router/routes/_workbench.plugins.index'

describe('plugin catalog overview', () => {
	it('computes the same mutually exclusive status counts used by the filters', () => {
		const running: PluginStatusSnapshot = {
			...status('Running', 'available', 'running'),
			recentUpdate: {
				batch: {
					scope: 'application',
					outcome: 'restored-previous',
					phase: 'application-reload',
					sequence: 2,
					durationMs: 14,
				},
				lifecycle: null,
			},
		}
		const stopped = status('Stopped', 'available', 'stopped')
		const unavailable = status('Unavailable', 'unavailable', 'running')

		const overview = buildOverview(controlCatalog([running, stopped, unavailable]))

		expect(overview.statusCounts).toEqual({ running: 1, stopped: 1, unavailable: 1 })
		expect(overview.total).toBe(3)
		expect(overview.attentionCount).toBe(1)
		expect(overview.statuses[running.route]?.presentation.blocking).toBe(false)
		expect(overview).not.toHaveProperty('autoStart')
		expect(overview.statuses[running.route]).toMatchObject({
			packageName: '@fixture/catalog',
			definitionLabel: '@fixture/catalog',
			exportName: 'Running',
			executionBadge: { label: '更新未报告' },
			recentUpdateSearchTerms: expect.arrayContaining(['restored-previous', '补偿']),
			recentUpdateWarning: {
				label: '应用重载失败 · 已用上一应用定义恢复',
				tone: 'yellow',
				description: expect.stringContaining('全新补偿宿主'),
			},
		})
	})

	it('hides uniform update badges while keeping execution search and shows mixed modes', () => {
		const native: PluginStatusSnapshot = {
			...status('Native', 'available', 'running'),
			execution: {
				kind: 'native',
				origin: 'fixed',
				artifact: { kind: 'application-bundle' },
				update: { kind: 'next-start' },
			},
		}
		const uniform = buildOverview(controlCatalog([native])).statuses[native.route]!
		expect(uniform.executionBadge).toBeUndefined()
		expect(
			matchesPluginSearch(uniform, parseSearchTokens('exec:next-start'), DEFAULT_STATUS_FILTER),
		).toBe(true)
		const mixed = buildOverview(controlCatalog([native, status('Unknown', 'available', 'running')]))
		expect(mixed.statuses[native.route]?.executionBadge).toBeDefined()
	})

	it('includes a running plugin with a failed attachment in attention without changing its lifecycle controls', () => {
		const plugin: PluginStatusSnapshot = {
			...status('Running', 'available', 'running'),
			issues: [{ id: 'binding', code: 'attachment_setup_failed', message: 'setup failed' }],
		}
		const overview = buildOverview(controlCatalog([plugin]))
		const row = overview.statuses[plugin.route]!
		expect(overview.attentionCount).toBe(1)
		expect(row.presentation).toMatchObject({ blocking: true, status: 'error', label: '接入异常' })
		expect(
			matchesPluginSearch(row, parseSearchTokens(''), {
				...DEFAULT_STATUS_FILTER,
				attentionOnly: true,
			}),
		).toBe(true)
		expect(describePluginControl(plugin)).toMatchObject({
			statusLabel: row.presentation.label,
			statusDescription: 'setup failed',
			primaryCommand: 'restart',
		})
	})

	it('maps catalog filter presets cleanly into table status filters', () => {
		expect(mapPresetToOpsFilter(undefined)).toBe('all')
		expect(mapPresetToOpsFilter('all')).toBe('all')
		expect(mapPresetToOpsFilter('running')).toBe('running')
		expect(mapPresetToOpsFilter('stopped')).toBe('stopped')
		expect(mapPresetToOpsFilter('attention')).toBe('attention')
		expect(mapPresetToOpsFilter('unavailable')).toBe('attention')
	})
})

function status(
	name: string,
	availability: PluginStatusSnapshot['availability'],
	lifecycleState: PluginStatusSnapshot['lifecycleState'],
): PluginStatusSnapshot {
	const address: PluginNodeAddress = {
		definition: {
			entry: { kind: 'package-root', packageName: '@fixture/catalog' },
			exportName: name,
		},
		variant: 'default',
	}
	return {
		address,
		reference: `package:@fixture/catalog::${name}`,
		route: `v1/package/${name}/@fixture/catalog`,
		displayName: name,
		label: { title: name, text: name },
		rootExportName: name,
		autoStart: false,
		sessionIntent: 'inherit',
		desiredState: lifecycleState,
		activationReason: null,
		lifecycleState,
		availability,
		issues: [],
		execution: {
			kind: 'unreported',
			artifact: { kind: 'unreported' },
			update: { kind: 'unreported' },
		},
		recentUpdate: null,
	}
}
