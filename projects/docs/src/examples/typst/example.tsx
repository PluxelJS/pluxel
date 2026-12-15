'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useMounted } from '@mantine/hooks'
import type { TypstSourceEditorProps } from '@pluxel/plugin-typst/tiptap/react'
import parserWasm from '@pluxel/plugin-typst/source/parser.wasm?url'
import {
	ArrowUpRight,
	FileText,
	Workflow,
	RotateCcw,
	Square,
	Play,
	Terminal,
	CircleHelp,
} from 'lucide-react'
import { fontFamilies, initialSource } from './document'
import initialPreviewUrl from '../../../.cache/typst-example/initial.svg?url&no-inline'
import type { ExampleBlock, ExampleDraft, ThemeVersion } from './protocol'
import { useTypstRuntime } from './use-runtime'
import { ExamplePreview } from './preview'
import './style.css'

async function loadEditor() {
	const [editor, project] = await Promise.all([
		import('./editor'),
		import('@pluxel/plugin-typst/source/browser').then(({ createTypstSourceProject }) =>
			createTypstSourceProject({ files: { 'main.typ': initialSource }, parserWasm }),
		),
	])
	return { ...editor, project }
}

export function TypstExample() {
	const mounted = useMounted()
	const [draft, setDraft] = useState<ExampleDraft>({
		source: initialSource,
		revision: 0,
	})
	const [editing, setEditing] = useState<Awaited<ReturnType<typeof loadEditor>>>()
	const project = editing?.project
	const [example, setExample] = useState<'typst' | 'hmr'>('typst')
	const [pane, setPane] = useState<'editor' | 'source'>('editor')
	const {
		state,
		compilation,
		error,
		plugins,
		events,
		theme,
		update,
		restart,
		stop,
		replaceTheme,
		font,
		selectFont,
	} = useTypstRuntime(draft)
	const fontInput = useRef<HTMLInputElement>(null)
	const [selectedBlock, setSelectedBlock] = useState<string>()
	const [navigation, setNavigation] = useState('')
	const [validationError, setValidationError] = useState('')
	const editor = useRef<Parameters<NonNullable<TypstSourceEditorProps['onEditor']>>[0]>(null)
	const onEditor = useCallback<NonNullable<TypstSourceEditorProps['onEditor']>>((value) => {
		editor.current = value
	}, [])
	const revision = useRef(draft.revision)
	revision.current = draft.revision
	const pointer = useRef<{ x: number; y: number } | undefined>(undefined)
	const previewCurrent =
		compilation?.revision === draft.revision &&
		compilation.theme === theme &&
		compilation.font === font &&
		state !== 'updating'

	useEffect(() => {
		let active = true
		let unsubscribe: (() => void) | undefined
		void loadEditor()
			.then((value) => {
				if (!active) return
				setEditing(value)
				unsubscribe = value.project.subscribe(() => {
					const snapshot = value.project.snapshot()
					revision.current = snapshot.revision
					setDraft({ source: snapshot.files['main.typ'] as string, revision: snapshot.revision })
					setSelectedBlock(undefined)
					setNavigation('')
					setValidationError('')
				})
				return undefined
			})
			.catch((cause: unknown) => {
				if (active) setValidationError(String(cause))
			})
		return () => {
			active = false
			unsubscribe?.()
		}
	}, [])
	function changed(change: { source: string }) {
		if (!project) return
		const result = project.apply({
			baseRevision: project.revision,
			patches: [
				{
					path: 'main.typ',
					from: 0,
					to: new TextEncoder().encode(draft.source).length,
					text: change.source,
				},
			],
		})
		if (!result.ok) setValidationError(result.issues.map((issue) => issue.message).join('\n'))
	}

	function revealRegion(position: number) {
		if (!previewCurrent || !compilation || compilation.revision !== revision.current) return
		const block = compilation.blocks.find((item) => position >= item.from && position <= item.to)
		if (!block) return
		setSelectedBlock(block.id)
		setNavigation(`正文 → 预览：${block.label}`)
	}

	function navigateToEditor(block: ExampleBlock) {
		if (!previewCurrent || !compilation || compilation.revision !== revision.current) return
		const current = editor.current
		if (!current || !editing) return
		setExample('typst')
		setPane('editor')
		setSelectedBlock(block.id)
		setNavigation(`预览 → 正文：${block.label}`)
		const snapshotRevision = compilation.revision
		requestAnimationFrame(() => {
			if (snapshotRevision !== revision.current || current.isDestroyed) return
			editing.selectBlock(current.view, block.from)
		})
	}

	const stateLabel = {
		idle: '编辑后自动运行',
		stopped: '已停止',
		starting: font === 'full' ? '正在加载编译器和完整字库…' : '正在启动编译器…',
		compiling: '正在编译…',
		updating: '正在热替换插件…',
		ready: error
			? '编译失败，请修改后重试'
			: previewCurrent
				? '运行中 · 自动编译'
				: '等待自动编译…',
		stopping: '正在释放资源…',
	}[state]
	const previewLabel = !compilation
		? '初始示例'
		: error || validationError || state === 'stopped' || state === 'stopping'
			? '上次成功结果'
			: previewCurrent
				? editing
					? '点击定位正文块'
					: '排版完成'
				: '正在更新 · 保留上次结果'
	const runLabel = state === 'idle' ? '运行示例' : '重新启动'
	const fontOptions = (
		<span className="typst-example-font-options">
			<button type="button" disabled={!mounted} onClick={() => fontInput.current?.click()}>
				使用本地字体
			</button>
			{font !== 'full' && (
				<button type="button" disabled={!mounted} onClick={() => selectFont('full')}>
					下载完整文楷（25.6 MB）
				</button>
			)}
			{font !== 'example' && (
				<button type="button" onClick={() => selectFont('example')}>
					切回示例字库
				</button>
			)}
		</span>
	)

	return (
		<div className="typst-example" data-example={example}>
			<input
				hidden
				ref={fontInput}
				type="file"
				accept=".ttf,.otf,.ttc"
				aria-label="本地排版字体"
				onChange={(event) => {
					const file = event.currentTarget.files?.[0]
					if (file) selectFont(file)
					event.currentTarget.value = ''
				}}
			/>
			<aside className="typst-example-sidebar">
				<h1>
					Examples <span>02</span>
				</h1>
				<nav aria-label="示例列表">
					<button
						type="button"
						disabled={!mounted}
						aria-current={example === 'typst' ? 'page' : undefined}
						onClick={() => setExample('typst')}
					>
						<FileText aria-hidden="true" />
						<span>Typst 实时排版</span>
					</button>
					<button
						type="button"
						disabled={!mounted}
						aria-current={example === 'hmr' ? 'page' : undefined}
						onClick={() => {
							setExample('hmr')
							if (state === 'idle') restart()
						}}
					>
						<Workflow aria-hidden="true" />
						<span>插件热替换</span>
					</button>
				</nav>
				<div className="typst-example-sidebar-footer">
					<span>浏览器内运行</span>
					<a href="/docs/plugins/rendering/typst#浏览器编译">
						接入文档 <ArrowUpRight aria-hidden="true" />
					</a>
				</div>
			</aside>
			<div className="typst-example-content">
				<header className="typst-example-toolbar">
					<div className="typst-example-title">
						<h2>{example === 'typst' ? 'Typst' : '插件热替换'}</h2>
						<span role="status" aria-live="polite" data-state={error ? 'error' : state}>
							{stateLabel}
							{previewCurrent && state === 'ready' ? ` · ${compilation.durationMs} ms` : ''}
						</span>
					</div>
					<div className="typst-example-actions">
						{state === 'idle' || state === 'stopped' ? (
							<button
								type="button"
								className="typst-example-run"
								disabled={!mounted}
								onClick={restart}
								title={runLabel}
								aria-label={runLabel}
							>
								<Play aria-hidden="true" />
								<span>{runLabel}</span>
							</button>
						) : (
							<button
								type="button"
								disabled={state === 'stopping'}
								onClick={stop}
								title="停止"
								aria-label="停止"
							>
								<Square aria-hidden="true" />
								<span>停止</span>
							</button>
						)}
						<button
							type="button"
							title="恢复示例"
							disabled={!project}
							aria-label="恢复示例"
							onClick={() => {
								changed({ source: initialSource })
								setPane('editor')
							}}
						>
							<RotateCcw aria-hidden="true" />
							<span>恢复示例</span>
						</button>
						<details className="typst-example-help">
							<summary title="使用说明" aria-label="使用说明">
								<CircleHelp aria-hidden="true" />
							</summary>
							<div>
								首次运行会加载
								WASM。示例用字已内置。排版更多汉字时，可以选用本地字体或下载完整文楷。
								{fontOptions}
								<a href="/docs/plugins/rendering/typst#浏览器编译">
									查看完整说明 <ArrowUpRight aria-hidden="true" />
								</a>
							</div>
						</details>
					</div>
				</header>
				<div className="typst-example-workspace">
					<section
						className="typst-example-editor"
						aria-label="Typst 编辑器"
						hidden={example !== 'typst'}
					>
						<div className="typst-example-pane-title">
							<div className="typst-example-tabs" role="tablist" aria-label="编辑方式">
								<button
									type="button"
									role="tab"
									id="example-editor-tab"
									disabled={!mounted}
									aria-controls="example-editor-panel"
									aria-selected={pane === 'editor'}
									onClick={() => setPane('editor')}
								>
									正文编辑器
								</button>
								<button
									type="button"
									role="tab"
									id="example-source-tab"
									disabled={!mounted}
									aria-controls="example-source-panel"
									aria-selected={pane === 'source'}
									onClick={() => setPane('source')}
								>
									Typst 源码
								</button>
							</div>
						</div>
						<div
							role="tabpanel"
							id="example-editor-panel"
							aria-labelledby="example-editor-tab"
							hidden={pane !== 'editor'}
						>
							<div
								className="typst-example-rich-editor"
								onPointerDown={(event) => {
									pointer.current = { x: event.clientX, y: event.clientY }
								}}
								onPointerUp={(event) => {
									const start = pointer.current
									pointer.current = undefined
									const current = editor.current
									const selection = current?.view.dom.ownerDocument.getSelection()
									if (
										!start ||
										!current ||
										event.button !== 0 ||
										event.ctrlKey ||
										event.metaKey ||
										event.altKey ||
										event.shiftKey ||
										Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4 ||
										!(event.target as HTMLElement).closest('.tiptap') ||
										!selection?.isCollapsed ||
										!selection.anchorNode ||
										!current.view.dom.contains(selection.anchorNode)
									)
										return
									revealRegion(current.view.posAtDOM(selection.anchorNode, selection.anchorOffset))
								}}
							>
								{editing ? (
									<editing.TypstSourceEditor
										project={editing.project}
										path="main.typ"
										fontFamilies={fontFamilies}
										editable
										onEditor={onEditor}
										onSelection={(position) => {
											if (editor.current?.isFocused && editor.current.state.selection.empty)
												revealRegion(position)
										}}
										onReveal={revealRegion}
										onIssues={(issues) =>
											setValidationError(issues.map((issue) => issue.message).join('\n'))
										}
									/>
								) : (
									<pre className="typst-example-source-preview">{initialSource}</pre>
								)}
							</div>
						</div>
						<div
							role="tabpanel"
							id="example-source-panel"
							aria-labelledby="example-source-tab"
							hidden={pane !== 'source'}
						>
							<textarea
								id="typst-source"
								aria-label="main.typ"
								spellCheck={false}
								maxLength={8_000}
								readOnly={!project}
								value={draft.source}
								onChange={(event) => {
									changed({ source: event.target.value })
								}}
							/>
						</div>
					</section>
					<section
						className="typst-example-replacement"
						aria-label="插件热替换演示"
						hidden={example !== 'hmr'}
					>
						<div className="typst-example-pane-title">
							<span>ThemePlugin</span>
							<span>代码版本</span>
						</div>
						<div className="typst-example-replacement-body">
							<label className="typst-example-theme">
								热替换排版插件
								<select
									aria-label="热替换排版插件"
									value={theme}
									disabled={state === 'starting' || state === 'stopped' || state === 'stopping'}
									onChange={(event) => {
										setNavigation('')
										replaceTheme(event.target.value as ThemeVersion)
									}}
								>
									<option value="classic">简洁版</option>
									<option value="color">彩色版</option>
								</select>
							</label>
							<p className="typst-example-hint">切换插件实现，观察右侧排版与下方生命周期变化。</p>
							<div className="typst-example-dependencies" aria-label="插件依赖">
								<div>
									<code>ThemePlugin</code>
									<span>排版规则</span>
								</div>
								<div>
									<code>TypstPlugin</code>
									<span>WASM 编译器</span>
								</div>
								<div>
									<code>ReportPlugin</code>
									<span>依赖两者生成文档</span>
								</div>
							</div>
							{update ? (
								<div className="typst-example-update" aria-label="热替换结果">
									<div>目录 #{update.catalogRevision}</div>
									<p>
										<span>替换：</span>
										<code>{update.replaced.join('、')}</code>
									</p>
									<p>
										<span>重启：</span>
										<code>{update.restarted.join('、')}</code>
									</p>
									<p>
										<span>保留：</span>
										<code>{update.retained.join('、')}</code>
									</p>
								</div>
							) : (
								<p className="typst-example-hint">
									当前插件：{plugins.length > 0 ? plugins.join('、') : '正在加载…'}
								</p>
							)}
							<p className="typst-example-hint">
								两版代码预先打包，由 Host 执行真实替换。编辑内容、撤销记录与编译器实例保留。
							</p>
						</div>
					</section>
					<section className="typst-example-preview" aria-label="文档预览">
						<div className="typst-example-pane-title">
							排版预览
							<span>{previewLabel}</span>
						</div>
						{compilation ? (
							<ExamplePreview
								compilation={compilation}
								fontOptions={
									font === 'example' && compilation.font === font ? fontOptions : undefined
								}
								navigationEnabled={previewCurrent && Boolean(editing)}
								selectedBlock={selectedBlock}
								onNavigate={navigateToEditor}
							/>
						) : (
							<div className="typst-example-initial-preview">
								<img src={initialPreviewUrl} alt="初始文档的 Typst 排版结果" />
							</div>
						)}
					</section>
				</div>
				<p className="typst-example-navigation" aria-live="polite">
					{!compilation
						? '编辑正文或点击运行，即可实时排版。'
						: !previewCurrent
							? '预览为上次结果，更新完成后恢复对照跳转。'
							: !editing
								? '编辑器就绪后可点击预览定位正文。'
								: navigation ||
									(compilation.blocks.length === 0
										? '当前源码没有可确认的正文块；可继续编辑源码并查看编译结果。'
										: '点击正文或预览，双向定位到对应的段落、列表或表格。')}
				</p>
				{validationError || error ? (
					<pre role="alert" className="typst-example-error">
						{validationError || error}
					</pre>
				) : null}
				<details className="typst-example-runtime" open={example === 'hmr' ? true : undefined}>
					<summary>
						<Terminal aria-hidden="true" />
						<span>运行记录</span>
						<span className="typst-example-log-count">{events.length}</span>
					</summary>
					<ol aria-label="运行记录">
						{events.map((message, index) => (
							<li key={`${index}-${message}`}>{message}</li>
						))}
					</ol>
				</details>
			</div>
		</div>
	)
}
