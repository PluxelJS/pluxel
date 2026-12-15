import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import type {
	PluginCatalogSnapshot,
	PluginStatusSnapshot,
	PluginDeploymentPolicy,
} from '@pluxel/services/management/client'
import { pluginDefinitionIndexKey, pluginNodeIndexKey } from '@pluxel/core'
import type { HostInputMode, HostNodePolicyTarget } from '@pluxel/host'

const statusIndexes = new WeakMap<
	readonly PluginStatusSnapshot[],
	ReadonlyMap<string, PluginStatusSnapshot>
>()

export function findPluginByRoute(
	catalog: PluginCatalogSnapshot | null,
	route: string,
): PluginStatusSnapshot | undefined {
	if (!catalog) return undefined
	let index = statusIndexes.get(catalog.plugins)
	if (!index) {
		index = new Map(catalog.plugins.map((plugin) => [plugin.route, plugin]))
		statusIndexes.set(catalog.plugins, index)
	}
	return index.get(route)
}

function targetKey(target: HostNodePolicyTarget): string {
	return 'node' in target
		? `${target.field}:${pluginNodeIndexKey(target.node)}`
		: `${target.field}:${pluginNodeIndexKey(target.consumer)}:${pluginDefinitionIndexKey(target.requirement)}`
}

function indexPolicy(policy: PluginDeploymentPolicy) {
	return {
		nodeModes: new Map(policy.nodeModes.map(({ node, mode }) => [pluginNodeIndexKey(node), mode])),
		selections: new Map(
			policy.selections.map((selection) => [targetKey(selection.target), selection]),
		),
	}
}

const policyIndexes = new WeakMap<PluginDeploymentPolicy, ReturnType<typeof indexPolicy>>()

export function readPluginPolicyTarget(
	policy: PluginDeploymentPolicy | undefined,
	target: HostNodePolicyTarget | 'providerDefaults',
) {
	if (!policy) return undefined
	let mode: HostInputMode
	let source: PluginDeploymentPolicy['providerDefaultsSource']
	let shadowed: boolean
	if (target === 'providerDefaults') {
		mode = policy.mode.providerDefaults
		source = policy.providerDefaultsSource
		shadowed = policy.providerDefaultsShadowed
	} else {
		let index = policyIndexes.get(policy)
		if (!index) {
			index = indexPolicy(policy)
			policyIndexes.set(policy, index)
		}
		const node = 'node' in target ? target.node : target.consumer
		const selection = index.selections.get(targetKey(target))
		mode =
			selection?.mode ?? index.nodeModes.get(pluginNodeIndexKey(node)) ?? policy.mode[target.field]
		source = selection?.source ?? 'default'
		shadowed = selection?.shadowed ?? false
	}
	const canWrite =
		!policy.readonly &&
		mode !== 'declared-only' &&
		(mode !== 'declared-first' || source !== 'declared')
	return { mode, source, shadowed, canWrite }
}

export function describePluginPolicyTarget(
	value: ReturnType<typeof readPluginPolicyTarget>,
	locale: Locale = baseLocale,
): string {
	const opts = { locale }
	if (!value) return m['plugin.policy.loading']({}, opts)
	const source = {
		declared: m['plugin.policy.sourceDeclared']({}, opts),
		saved: m['plugin.policy.sourceSaved']({}, opts),
		default: m['plugin.policy.sourceDefault']({}, opts),
	}[value.source]
	const shadowed = value.shadowed ? ` · ${m['plugin.policy.shadowed']({}, opts)}` : ''
	return `${value.mode} · ${source}${shadowed} · ${
		value.canWrite ? m['plugin.policy.writable']({}, opts) : m['plugin.policy.readonly']({}, opts)
	}`
}

type PluginIssue = PluginStatusSnapshot['issues'][number]

const LIFECYCLE_FAILURES = new Set<PluginIssue['code']>([
	'resolve_failed',
	'config_failed',
	'start_failed',
	'dependency_blocked',
	'drain_failed',
])

function isAttachmentFailure(issue: PluginIssue): boolean {
	return issue.code === 'attachment_setup_failed' || issue.code === 'attachment_cleanup_failed'
}

export function isPluginFailure(issue: PluginIssue): boolean {
	return LIFECYCLE_FAILURES.has(issue.code) || isAttachmentFailure(issue)
}

export type PluginAttention = Readonly<{
	tone: 'error' | 'pending' | 'warning'
	label: string
	message: string | null
}>

/** True when the plugin is blocked, failed, unavailable, or waiting to start (excludes non-blocking diagnostics on healthy running plugins). */
export function isBlockingAttention(attention: PluginAttention | null): boolean {
	return attention !== null && attention.tone !== 'warning'
}

export type PluginStatusPresentation = Readonly<{
	status: 'error' | 'unavailable' | 'running' | 'pending' | 'stopped'
	label: string
	attention: PluginAttention | null
	blocking: boolean
}>

/** Canonical single-source status projection shared by Home queues, Catalog rows, and Dependency Graph. */
export function describePluginStatus(
	plugin: Pick<PluginStatusSnapshot, 'issues' | 'availability' | 'desiredState' | 'lifecycleState'>,
	locale: Locale = baseLocale,
): PluginStatusPresentation {
	const opts = { locale }
	const attention = pluginAttention(plugin, locale)
	const blocking = isBlockingAttention(attention)
	if (plugin.availability === 'unavailable')
		return {
			status: 'unavailable',
			label: m['catalog.statusUnavailable']({}, opts),
			attention,
			blocking,
		}
	if (attention?.tone === 'error' || attention?.tone === 'pending')
		return { status: attention.tone, label: attention.label, attention, blocking }
	const running = plugin.lifecycleState === 'running'
	return {
		status: running ? 'running' : 'stopped',
		label: running ? m['catalog.statusRunning']({}, opts) : m['catalog.statusStopped']({}, opts),
		attention,
		blocking,
	}
}

/** Why a Plugin needs an operator's attention, or `null` when its runtime facts agree. */
export function pluginAttention(
	plugin: Pick<PluginStatusSnapshot, 'issues' | 'availability' | 'desiredState' | 'lifecycleState'>,
	locale: Locale = baseLocale,
): PluginAttention | null {
	const opts = { locale }
	const issues = plugin.issues ?? []
	const failure = issues.find((issue) => LIFECYCLE_FAILURES.has(issue.code))
	if (failure)
		return {
			tone: 'error',
			label:
				failure.code === 'dependency_blocked'
					? m['plugin.status.dependencyBlocked']({}, opts)
					: failure.code === 'drain_failed'
						? m['plugin.status.drainFailed']({}, opts)
						: failure.code === 'start_failed'
							? m['plugin.status.startFailed']({}, opts)
							: m['plugin.status.runtimeError']({}, opts),
			message: failure.message,
		}
	const attachment = issues.find(isAttachmentFailure)
	if (attachment)
		return {
			tone: 'error',
			label: m['plugin.status.attachmentError']({}, opts),
			message: attachment.message,
		}
	if (plugin.availability === 'unavailable')
		return {
			tone: 'error',
			label: m['plugin.status.unavailable']({}, opts),
			message: issues[0]?.message ?? null,
		}
	if (issues[0])
		return {
			tone:
				plugin.lifecycleState !== 'running' && plugin.desiredState === 'running'
					? 'error'
					: 'warning',
			label: m['plugin.status.assemblyIssue']({}, opts),
			message: issues[0].message,
		}
	if (plugin.desiredState === 'running' && plugin.lifecycleState !== 'running')
		return { tone: 'pending', label: m['plugin.status.waitingStart']({}, opts), message: null }
	return null
}
