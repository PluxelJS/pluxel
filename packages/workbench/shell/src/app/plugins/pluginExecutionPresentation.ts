import { baseLocale, m, type Locale } from '#i18n'
import {
	formatPluginNodeReference,
	type PluginDefinitionAddress,
	type PluginEntryAddress,
} from '@pluxel/core'
import type {
	PluginExecutionSnapshot,
	PluginRecentUpdateSnapshot,
	PluginStatusSnapshot,
} from '@pluxel/services/management/client'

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
			return execution.origin === 'fixed'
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
						currentLabel: m['plugin.exec.viteSource']({}, opts),
						artifactLabel: art,
						updateLabel: m['plugin.exec.viteSourceUpdate']({}, opts),
						searchTerms: [
							'vite',
							'source',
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
	const isEn = locale === 'en'
	const batch = describeUpdateBatch(update?.batch ?? null, locale)
	if (!update) return { ...batch, warning: false, batchLabel: null, details: [] }
	const scope =
		update.batch.scope === 'application'
			? m['plugin.exec.scopeApp']({}, opts)
			: m['plugin.exec.scopeBatch']({}, opts)
	const batchLabel = isEn ? `${scope}: ${batch.label}` : `${scope}：${batch.label}`
	const diagnostic = update.batch.error
	const diagnosticDetails = diagnostic
		? [
				isEn ? `Batch error: ${diagnostic.message}` : `批次错误：${diagnostic.message}`,
				...(diagnostic.file
					? [isEn ? `Failed file: ${diagnostic.file}` : `失败文件：${diagnostic.file}`]
					: []),
				...(diagnostic.importChain.length > 0
					? [
							isEn
								? `Import chain: ${diagnostic.importChain.join(' → ')}`
								: `导入链：${diagnostic.importChain.join(' → ')}`,
						]
					: []),
			]
		: []
	const searchTerms = [...batch.searchTerms, ...diagnosticDetails]
	const issues = update.lifecycle?.issues ?? []
	if (issues.length > 0) {
		const first = issues[0]!
		const stages = isEn
			? ({
					resolve: 'Dependency resolution failed',
					config: 'Configuration validation failed',
					start: 'Startup failed',
					dependency: 'Blocked by dependency',
					drain: 'Cleanup failed',
					attachment: 'Optional attachment failed',
				} as const)
			: ({
					resolve: '依赖解析失败',
					config: '配置校验失败',
					start: '启动失败',
					dependency: '被依赖阻塞',
					drain: '资源清理异常',
					attachment: '可选接入异常',
				} as const)
		return {
			label: isEn ? `Last update · ${stages[first.phase]}` : `上次更新 · ${stages[first.phase]}`,
			tone: 'red',
			warning: true,
			batchLabel,
			meta: batch.meta,
			details: [
				...diagnosticDetails,
				...issues.map((issue) =>
					isEn
						? `${stages[issue.phase]}: ${issue.message}${issue.blockedBy ? ` (dependency: ${issue.blockedBy})` : ''}`
						: `${stages[issue.phase]}：${issue.message}${issue.blockedBy ? `（依赖：${issue.blockedBy}）` : ''}`,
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
	const isEn = locale === 'en'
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
				label: isEn ? 'Update applied' : '更新已应用',
				tone: 'teal',
				meta: attempt,
				searchTerms: ['applied', 'success', '更新已应用'],
			}
		case 'applied-with-issues': {
			const lifecycleIssue = update.phase === 'lifecycle'
			return {
				label: isEn
					? lifecycleIssue
						? 'Batch committed · lifecycle issues'
						: 'Batch committed · post-commit issues'
					: lifecycleIssue
						? '本批更新已提交 · 部分生命周期异常'
						: '本批更新已提交 · 提交后异常',
				tone: 'red',
				meta: `${attempt} · ${
					isEn
						? lifecycleIssue
							? 'lifecycle phase'
							: 'commit phase'
						: lifecycleIssue
							? '生命周期阶段'
							: '提交阶段'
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
				label: isEn ? 'Application startup failed' : '应用启动失败',
				tone: 'red',
				meta: attempt,
				searchTerms: ['failed', 'application-reload', '应用启动失败'],
			}
		case 'restored-previous':
			return {
				label: isEn
					? 'App reload failed · restored previous definition'
					: '应用重载失败 · 已用上一应用定义恢复',
				tone: 'yellow',
				meta: isEn
					? `${attempt} · started clean recovery host without reviving old generation`
					: `${attempt} · 已启动全新补偿宿主，未复活旧运行代`,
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
				label: isEn ? 'Update failed · previous version retained' : '更新失败 · 已保留上一版本',
				tone: 'yellow',
				meta: `${attempt} · ${failurePhaseLabel(update.phase, locale)}`,
				searchTerms: ['retained-previous', update.phase, '更新失败', '已保留上一版本'],
			}
	}
}

function artifactLabel(kind: PluginExecutionSnapshot['artifact']['kind'], locale: Locale): string {
	const isEn = locale === 'en'
	switch (kind) {
		case 'application-bundle':
			return isEn ? 'App Bundle' : '应用 Bundle'
		case 'source-module':
			return isEn ? 'Source module' : '源码模块'
		case 'built-module':
			return isEn ? 'Built module' : '构建模块'
		case 'unreported':
			return m['plugin.exec.unreportedArtifact']({}, { locale })
	}
}

function failurePhaseLabel(
	phase: Extract<PluginRecentUpdateSnapshot['batch'], { outcome: 'retained-previous' }>['phase'],
	locale: Locale,
): string {
	const isEn = locale === 'en'
	switch (phase) {
		case 'evaluate':
			return isEn ? 'module evaluation' : '模块求值阶段'
		case 'artifacts':
			return isEn ? 'UI artifact build' : '界面产物准备阶段'
		case 'inject':
			return isEn ? 'injection phase' : '注入阶段'
		case 'commit':
			return isEn ? 'commit phase' : '提交阶段'
	}
}

function formatDuration(durationMs: number): string {
	if (durationMs < 1) return `${durationMs.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')} ms`
	if (durationMs < 100) return `${durationMs.toFixed(1).replace(/\.0$/, '')} ms`
	return `${Math.round(durationMs)} ms`
}
