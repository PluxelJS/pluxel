import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import type {
	PluginCatalogSection,
	PluginCatalogSnapshot,
	PluginStatusSnapshot,
	PluginStatePolicy,
} from '@pluxel/services/management/client'
import { pluginDefinitionIndexKey, pluginNodeIndexKey } from '@pluxel/core'
import type { HostInputMode, HostNodePolicyTarget } from '@pluxel/host'

export type PluginStatusEntry = Readonly<
	Omit<PluginStatusSnapshot, 'label'> & {
		/** Canonical catalog identity used by routes and local view state. */
		id: string
		label: string
	}
>

export type PluginOverview = Readonly<{
	statePolicy: PluginStatePolicy
	status: Readonly<{
		statuses: readonly PluginStatusEntry[]
		summary: PluginCatalogSnapshot['summary']
	}>
	sections: readonly PluginCatalogSection[]
}>

function projectStatus(entry: PluginStatusSnapshot): PluginStatusEntry {
	return Object.freeze({ ...entry, id: entry.route, label: entry.label.text })
}

export function buildPluginOverview(catalog: PluginCatalogSnapshot): PluginOverview {
	return Object.freeze({
		statePolicy: catalog.statePolicy,
		status: Object.freeze({
			statuses: Object.freeze(catalog.plugins.map(projectStatus)),
			summary: catalog.summary,
		}),
		sections: Object.freeze([...catalog.sections]),
	})
}

function targetKey(target: HostNodePolicyTarget): string {
	return 'node' in target
		? `${target.field}:${pluginNodeIndexKey(target.node)}`
		: `${target.field}:${pluginNodeIndexKey(target.consumerAddress)}:${pluginDefinitionIndexKey(target.requirementAddress)}`
}

function indexPolicy(policy: PluginStatePolicy) {
	return {
		nodeModes: new Map(policy.nodeModes.map(({ node, mode }) => [pluginNodeIndexKey(node), mode])),
		selections: new Map(
			policy.selections.map((selection) => [targetKey(selection.target), selection]),
		),
	}
}

const policyIndexes = new WeakMap<PluginStatePolicy, ReturnType<typeof indexPolicy>>()

export function readPluginPolicyTarget(
	policy: PluginStatePolicy | undefined,
	target: HostNodePolicyTarget | 'providerDefaults',
) {
	if (!policy) return undefined
	let mode: HostInputMode
	let source: PluginStatePolicy['providerDefaultsSource']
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
		const node = 'node' in target ? target.node : target.consumerAddress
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

const LIFECYCLE_FAILURES = new Set<string>([
	'resolve-failed',
	'config-failed',
	'start-failed',
	'dependency-blocked',
	'drain-failed',
])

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
	plugin: Pick<PluginStatusEntry, 'issues' | 'availability' | 'desiredState' | 'lifecycleState'>,
	locale: Locale = baseLocale,
): PluginStatusPresentation {
	const opts = { locale }
	const attention = pluginAttention(plugin, locale)
	const blocking = isBlockingAttention(attention)
	if (plugin.availability === 'unavailable') {
		return Object.freeze({
			status: 'unavailable',
			label: m['catalog.statusUnavailable']({}, opts),
			attention,
			blocking: true,
		})
	}
	if (attention?.tone === 'error') {
		return Object.freeze({
			status: 'error',
			label: attention.label,
			attention,
			blocking: true,
		})
	}
	if (plugin.lifecycleState === 'running') {
		return Object.freeze({
			status: 'running',
			label: m['catalog.statusRunning']({}, opts),
			attention,
			blocking: false,
		})
	}
	if (plugin.desiredState === 'running') {
		return Object.freeze({
			status: 'pending',
			label: m['catalog.rowWaiting']({}, opts),
			attention,
			blocking: true,
		})
	}
	return Object.freeze({
		status: 'stopped',
		label: m['catalog.statusStopped']({}, opts),
		attention,
		blocking,
	})
}

/** Why a Plugin needs an operator's attention, or `null` when its runtime facts agree. */
export function pluginAttention(
	plugin: Pick<PluginStatusEntry, 'issues' | 'availability' | 'desiredState' | 'lifecycleState'>,
	locale: Locale = baseLocale,
): PluginAttention | null {
	const opts = { locale }
	const issues = plugin.issues ?? []
	const failure = issues.find((issue) => LIFECYCLE_FAILURES.has(issue.code))
	if (failure)
		return {
			tone: 'error',
			label:
				failure.code === 'dependency-blocked'
					? m['plugin.status.dependencyBlocked']({}, opts)
					: m['plugin.status.runtimeError']({}, opts),
			message: failure.message,
		}
	const attachment = issues.find(
		(issue) =>
			issue.code === 'attachment-setup-failed' || issue.code === 'attachment-cleanup-failed',
	)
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
