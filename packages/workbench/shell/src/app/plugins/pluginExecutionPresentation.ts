import { baseLocale, type Locale } from '#i18n'
import { m } from '#i18n/messages'
import {
	formatPluginNodeReference,
	type PluginDefinitionAddress,
	type PluginEntryAddress,
} from '@pluxel/core'
import type { PluginExecutionSnapshot, PluginRecentUpdateSnapshot } from '@pluxel/host'
import type { PluginStatusSnapshot } from '@pluxel/services/management/client'

export type PluginPresentationTone = 'blue' | 'cyan' | 'gray' | 'orange' | 'red' | 'teal' | 'yellow'

export type PluginDefinitionPresentation = Readonly<{
	entryKind: PluginEntryAddress['kind']
	kindLabel: string
	compactLabel: string
	detailLabel: string
	packageName: string | null
	sourceSpace: string | null
	path: string | null
	exportName: string
	searchTerms: readonly string[]
}>

export type PluginExecutionPresentation = Readonly<{
	badgeLabel: string
	badgeTone: PluginPresentationTone
	currentLabel: string
	artifactLabel: string
	updateLabel: string
	searchTerms: readonly string[]
}>

export type PluginRecentUpdatePresentation = Readonly<{
	warning: boolean
	batchLabel: string | null
	details: readonly string[]
	label: string
	tone: PluginPresentationTone
	meta: string | null
	searchTerms: readonly string[]
}>

export type PluginRuntimePresentation = Readonly<{
	/** The only stable value offered for copy/share; never a loader module id or filesystem path. */
	canonicalReference: string
	definition: PluginDefinitionPresentation
	execution: PluginExecutionPresentation
	recentUpdate: PluginRecentUpdatePresentation
}>

export function describePluginRuntime(
	status: Pick<PluginStatusSnapshot, 'address' | 'reference' | 'execution' | 'recentUpdate'>,
	locale: Locale = baseLocale,
): PluginRuntimePresentation {
	return {
		canonicalReference: formatPluginNodeReference(status.address),
		definition: describePluginDefinition(status.address.definition, locale),
		execution: describePluginExecution(status.execution, locale),
		recentUpdate: describePluginRecentUpdate(status.recentUpdate, locale),
	}
}

export function describePluginDefinition(
	definition: PluginDefinitionAddress,
	locale: Locale = baseLocale,
): PluginDefinitionPresentation {
	const opts = { locale }
	const { entry, exportName } = definition
	if (entry.kind !== 'source-entry') {
		const specifier =
			entry.packageName + (entry.kind === 'package-subpath' ? entry.subpath.slice(1) : '')
		return {
			entryKind: entry.kind,
			kindLabel: m['plugin.exec.kindPackage']({}, opts),
			compactLabel: specifier,
			detailLabel: `${specifier} · ${exportName}`,
			packageName: entry.packageName,
			sourceSpace: null,
			path: null,
			exportName,
			searchTerms: ['package', entry.kind, '包', specifier, exportName],
		}
	}

	const sourceLocation = `${entry.sourceSpace}:${entry.path}`
	return {
		entryKind: entry.kind,
		kindLabel: m['plugin.exec.kindSource']({}, opts),
		compactLabel: sourceLocation,
		detailLabel: `${sourceLocation} · ${exportName}`,
		packageName: null,
		sourceSpace: entry.sourceSpace,
		path: entry.path,
		exportName,
		searchTerms: [
			'source',
			'source-entry',
			'源码',
			entry.sourceSpace,
			entry.path,
			sourceLocation,
			exportName,
		],
	}
}

export function describePluginExecution(
	execution: PluginExecutionSnapshot,
	locale: Locale = baseLocale,
): PluginExecutionPresentation {
	const opts = { locale }
	switch (execution.kind) {
		case 'native': {
			const art = artifactLabel(execution.artifact.kind, locale)
			return {
				badgeLabel: m['plugin.exec.nextStart']({}, opts),
				badgeTone: 'gray',
				currentLabel:
					execution.origin === 'fixed'
						? m['plugin.exec.nativeFixed']({}, opts)
						: m['plugin.exec.nativeSource']({}, opts),
				artifactLabel: art,
				updateLabel: m['plugin.exec.nativeUpdate']({}, opts),
				searchTerms: [
					'native',
					execution.origin,
					execution.artifact.kind,
					'next-start',
					'下次启动',
					'原生',
					art,
				],
			}
		}
		case 'vite': {
			const art = artifactLabel(execution.artifact.kind, locale)
			return execution.update.kind === 'host-reload'
				? {
						badgeLabel: m['plugin.exec.hostReload']({}, opts),
						badgeTone: 'orange',
						currentLabel: m['plugin.exec.viteFixed']({}, opts),
						artifactLabel: art,
						updateLabel: m['plugin.exec.viteFixedUpdate']({}, opts),
						searchTerms: ['vite', 'fixed', execution.artifact.kind, 'host-reload', '宿主重载', art],
					}
				: {
						badgeLabel: m['plugin.exec.defHmr']({}, opts),
						badgeTone: 'blue',
						currentLabel:
							execution.origin === 'fixed'
								? m['plugin.exec.viteFixed']({}, opts)
								: m['plugin.exec.viteSource']({}, opts),
						artifactLabel: art,
						updateLabel: m['plugin.exec.viteSourceUpdate']({}, opts),
						searchTerms: [
							'vite',
							execution.origin,
							execution.artifact.kind,
							'definition-hmr',
							'hmr',
							'定义 HMR',
							art,
						],
					}
		}
		case 'unreported':
			return {
				badgeLabel: m['plugin.exec.unreported']({}, opts),
				badgeTone: 'yellow',
				currentLabel: m['plugin.exec.unreportedExec']({}, opts),
				artifactLabel: m['plugin.exec.unreportedArtifact']({}, opts),
				updateLabel: m['plugin.exec.unreportedUpdate']({}, opts),
				searchTerms: [
					'unreported',
					'unknown',
					'未报告',
					'执行信息未报告',
					'制品未报告',
					'更新未报告',
				],
			}
	}
}

export function describePluginRecentUpdate(
	update: PluginRecentUpdateSnapshot | null,
	locale: Locale = baseLocale,
): PluginRecentUpdatePresentation {
	const opts = { locale }
	const batch = describeUpdateBatch(update?.batch ?? null, locale)
	if (!update) return { ...batch, warning: false, batchLabel: null, details: [] }
	const scope =
		update.batch.scope === 'application'
			? m['plugin.exec.scopeApp']({}, opts)
			: m['plugin.exec.scopeBatch']({}, opts)
	const batchLabel = m['plugin.label2']({ scope, label: batch.label }, { locale })
	const diagnostic = update.batch.error
	const diagnosticDetails = diagnostic
		? [
				m['plugin.batchError']({ message: diagnostic.message }, { locale }),
				...(diagnostic.file ? [m['plugin.failedFile']({ file: diagnostic.file }, { locale })] : []),
				...(diagnostic.importChain.length > 0
					? [m['plugin.importChain']({ value: diagnostic.importChain.join(' → ') }, { locale })]
					: []),
			]
		: []
	const searchTerms = [...batch.searchTerms, ...diagnosticDetails]
	const issues = update.lifecycle?.issues ?? []
	if (issues.length > 0) {
		const first = issues[0]!
		const stages = {
			resolve: m['plugin.exec.stageResolve']({}, opts),
			config: m['plugin.exec.stageConfig']({}, opts),
			start: m['plugin.exec.stageStart']({}, opts),
			dependency: m['plugin.exec.stageDependency']({}, opts),
			drain: m['plugin.exec.stageDrain']({}, opts),
			attachment: m['plugin.exec.stageAttachment']({}, opts),
		} as const
		return {
			label: m['plugin.lastUpdate']({ value: stages[first.phase] }, { locale }),
			tone: 'red',
			warning: true,
			batchLabel,
			meta: batch.meta,
			details: [
				...diagnosticDetails,
				...issues.map((issue) =>
					issue.blockedBy
						? m['plugin.exec.issueDetailBlocked'](
								{ stage: stages[issue.phase], message: issue.message, blockedBy: issue.blockedBy },
								opts,
							)
						: m['plugin.exec.issueDetail'](
								{ stage: stages[issue.phase], message: issue.message },
								opts,
							),
				),
			],
			searchTerms: [
				...searchTerms,
				...issues.flatMap((issue) => [issue.kind, issue.phase, issue.message]),
			],
		}
	}
	if (
		update.batch.outcome === 'applied' ||
		(update.batch.outcome === 'applied-with-issues' && update.batch.phase === 'lifecycle')
	) {
		return {
			...batch,
			label: update.lifecycle
				? m['plugin.exec.updated']({}, opts)
				: m['plugin.exec.updatedUnreported']({}, opts),
			tone: update.lifecycle ? 'teal' : 'gray',
			warning: false,
			batchLabel,
			details: diagnosticDetails,
			searchTerms,
		}
	}
	return { ...batch, warning: true, batchLabel, details: diagnosticDetails, searchTerms }
}

function describeUpdateBatch(
	update: PluginRecentUpdateSnapshot['batch'] | null,
	locale: Locale,
): Omit<PluginRecentUpdatePresentation, 'warning' | 'batchLabel' | 'details'> {
	const opts = { locale }
	if (!update) {
		return {
			label: m['plugin.exec.noUpdates']({}, { locale }),
			tone: 'gray',
			meta: null,
			searchTerms: ['none', 'no-update', '暂无更新记录', '本进程暂无更新记录'],
		}
	}

	const attempt = `#${update.sequence} · ${formatDuration(update.durationMs)}`
	switch (update.outcome) {
		case 'applied':
			return {
				label: m['plugin.updateApplied']({}, { locale }),
				tone: 'teal',
				meta: attempt,
				searchTerms: ['applied', 'success', '更新已应用'],
			}
		case 'applied-with-issues': {
			const lifecycleIssue = update.phase === 'lifecycle'
			return {
				label: lifecycleIssue
					? m['plugin.exec.batchCommittedLifecycle']({}, opts)
					: m['plugin.exec.batchCommittedPostCommit']({}, opts),
				tone: 'red',
				meta: `${attempt} · ${
					lifecycleIssue
						? m['plugin.exec.phaseLifecycle']({}, opts)
						: m['plugin.exec.phaseCommit']({}, opts)
				}`,
				searchTerms: [
					'applied-with-issues',
					update.phase,
					'新版本已提交',
					lifecycleIssue ? '生命周期异常' : '提交后异常',
				],
			}
		}
		case 'failed':
			return {
				label: m['plugin.applicationStartupFailed']({}, { locale }),
				tone: 'red',
				meta: attempt,
				searchTerms: ['failed', 'application-reload', '应用启动失败'],
			}
		case 'restored-previous':
			return {
				label: m['plugin.appReloadFailedRestoredPrevious']({}, { locale }),
				tone: 'yellow',
				meta: m['plugin.startedCleanRecoveryHostWithout']({ attempt }, { locale }),
				searchTerms: [
					'restored-previous',
					'application-reload',
					'compensation',
					'补偿',
					'更新失败',
					'上一应用定义',
					'全新补偿宿主',
				],
			}
		case 'retained-previous':
			return {
				label: m['plugin.updateFailedPreviousVersionRetained']({}, { locale }),
				tone: 'yellow',
				meta: `${attempt} · ${failurePhaseLabel(update.phase, locale)}`,
				searchTerms: ['retained-previous', update.phase, '更新失败', '已保留上一版本'],
			}
	}
}

function artifactLabel(kind: PluginExecutionSnapshot['artifact']['kind'], locale: Locale): string {
	switch (kind) {
		case 'application-bundle':
			return m['plugin.appBundle']({}, { locale })
		case 'source-module':
			return m['plugin.sourceModule']({}, { locale })
		case 'built-module':
			return m['plugin.builtModule']({}, { locale })
		case 'unreported':
			return m['plugin.exec.unreportedArtifact']({}, { locale })
	}
}

function failurePhaseLabel(
	phase: Extract<PluginRecentUpdateSnapshot['batch'], { outcome: 'retained-previous' }>['phase'],
	locale: Locale,
): string {
	switch (phase) {
		case 'evaluate':
			return m['plugin.moduleEvaluation']({}, { locale })
		case 'artifacts':
			return m['plugin.uiArtifactBuild']({}, { locale })
		case 'inject':
			return m['plugin.injectionPhase']({}, { locale })
		case 'commit':
			return m['plugin.commitPhase']({}, { locale })
	}
}

function formatDuration(durationMs: number): string {
	if (durationMs < 1) return `${durationMs.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')} ms`
	if (durationMs < 100) return `${durationMs.toFixed(1).replace(/\.0$/, '')} ms`
	return `${Math.round(durationMs)} ms`
}
