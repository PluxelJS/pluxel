'use client'

import '@mantine/core/styles.css'
import { Alert, Button, Code, Group, Select, Stack, Tabs, Text, Title } from '@mantine/core'
import { useTheme } from 'next-themes'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as v from 'valibot'
import * as f from 'valibot-form'
import { AutoForm, useAutoFormContext } from 'valibot-form/web'
import type {
	PlaygroundEditorHandle,
	PlaygroundMonacoEditorProps,
	PlaygroundTheme,
} from './configuration-playground-editor'
import {
	isPresetId,
	presets,
	serviceTemplate,
	type PlaygroundSelection,
} from './configuration-playground-templates'
import { configurationSchema } from './configuration-schema'
import { MantineThemeProvider } from './mantine-theme-provider'

type EditorModule = typeof import('./configuration-playground-editor')

const playgroundStorageKey = 'pluxel.configuration-playground.v1'

interface StoredPlayground {
	code: string
	lastRunCode: string
	preset: PlaygroundSelection
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null
}

function isStoredPlayground(value: unknown): value is StoredPlayground {
	return (
		isRecord(value) &&
		typeof value.code === 'string' &&
		typeof value.lastRunCode === 'string' &&
		(value.preset === 'custom' || (typeof value.preset === 'string' && isPresetId(value.preset)))
	)
}

function savePlayground(value: StoredPlayground) {
	localStorage.setItem(playgroundStorageKey, JSON.stringify(value))
}

function toExecutableBody(source: string): string {
	return source
		.replaceAll(/^\s*import\s+\*\s+as\s+v\s+from\s+['"]valibot['"];?\s*$/gm, '')
		.replaceAll(/^\s*import\s+\*\s+as\s+f\s+from\s+['"]valibot-form['"];?\s*$/gm, '')
		.replace(/\bexport\s+default\s+/, 'return ')
}

function evaluateSchemaModule(jsSource: string): f.FormObjectSchema {
	const executableCode = toExecutableBody(jsSource)
	// 编辑器有意在页面沙箱中执行用户编写的 schema。
	const result = new Function('v', 'f', `"use strict";\n${executableCode}`)(
		v,
		f,
	) as f.FormObjectSchema
	if (f.collectObjectEntries(result) === undefined) {
		throw new Error('Playground 需要 object、strictObject 或这些对象的交集')
	}
	return result
}

function compileSchemaFallback(code: string): f.FormObjectSchema {
	return evaluateSchemaModule(code.replaceAll(' as const', ''))
}

function JsonValue({ value }: { value: unknown }) {
	return (
		<Code block style={{ maxHeight: '18rem', overflow: 'auto', whiteSpace: 'pre-wrap' }}>
			{JSON.stringify(value, null, 2)}
		</Code>
	)
}

function ValueInspector({ schema }: { schema: f.FormObjectSchema }) {
	const { form } = useAutoFormContext()

	return (
		<form.Subscribe selector={(state) => state.values}>
			{(input) => {
				const result = v.safeParse(schema, input)
				return (
					<Stack gap="md">
						<section aria-labelledby="playground-input-title">
							<Title id="playground-input-title" order={3} size="sm" mb="xs">
								Input · 表单原始值
							</Title>
							<JsonValue value={input} />
						</section>
						<section aria-labelledby="playground-output-title">
							<Title id="playground-output-title" order={3} size="sm" mb="xs">
								Output · Valibot 归一化结果
							</Title>
							<JsonValue value={result.success ? result.output : { issues: result.issues }} />
						</section>
					</Stack>
				)
			}}
		</form.Subscribe>
	)
}

export function ConfigurationPlayground({
	initialHighlightedCode,
}: {
	initialHighlightedCode?: ReactNode
}) {
	const { resolvedTheme } = useTheme()
	const editorRef = useRef<PlaygroundEditorHandle | null>(null)
	const editorModuleRef = useRef<EditorModule | null>(null)
	const codeRef = useRef(serviceTemplate)
	const lastRunCodeRef = useRef(serviceTemplate)
	const selectionRef = useRef<PlaygroundSelection>('service')
	const [EditorComponent, setEditorComponent] = useState<
		((props: PlaygroundMonacoEditorProps) => ReactNode) | null
	>(null)
	const [editorReady, setEditorReady] = useState(false)
	const [schema, setSchema] = useState<f.FormObjectSchema>(() => configurationSchema)
	const [error, setError] = useState<string>()
	const [status, setStatus] = useState('使用当前 schema 生成表单（Cmd/Ctrl + Enter 运行）。')
	const [revision, setRevision] = useState(0)
	const [selection, setSelection] = useState<PlaygroundSelection>('service')
	const [dirty, setDirty] = useState(false)
	const editorTheme: PlaygroundTheme = resolvedTheme === 'dark' ? 'vitesse-dark' : 'vitesse-light'

	useEffect(() => {
		let active = true

		try {
			const stored: unknown = JSON.parse(localStorage.getItem(playgroundStorageKey) ?? 'null')
			if (isStoredPlayground(stored)) {
				codeRef.current = stored.code
				lastRunCodeRef.current = stored.lastRunCode
				const storedSelection =
					stored.preset === 'custom' ||
					(typeof stored.preset === 'string' && isPresetId(stored.preset))
						? stored.preset
						: 'custom'
				selectionRef.current = storedSelection
				setSelection(storedSelection)
				setDirty(stored.code !== stored.lastRunCode)
				try {
					const restoredSchema = compileSchemaFallback(stored.lastRunCode)
					setSchema(restoredSchema)
					setRevision((value) => value + 1)
					setStatus('已恢复上次编辑。')
				} catch {
					// Keep the restored source in the editor; TS worker will compile it once ready.
					setStatus('已恢复上次编辑，按 Cmd/Ctrl + Enter 或点击运行更新表单。')
				}
			}
		} catch {
			localStorage.removeItem(playgroundStorageKey)
		}

		async function loadEditor() {
			try {
				const module = await import('./configuration-playground-editor')
				if (!active) return
				editorModuleRef.current = module
				setEditorComponent(() => module.PlaygroundMonacoEditor)
			} catch (cause) {
				if (active) {
					setError(cause instanceof Error ? cause.message : '编辑器加载失败')
				}
			}
		}

		void loadEditor()

		return () => {
			active = false
		}
	}, [])

	const handleEditorChange = useCallback((nextCode: string) => {
		codeRef.current = nextCode
		const nextSelection =
			selectionRef.current !== 'custom' && presets[selectionRef.current].code === nextCode
				? selectionRef.current
				: 'custom'
		selectionRef.current = nextSelection
		setSelection(nextSelection)
		setDirty(nextCode !== lastRunCodeRef.current)
		savePlayground({
			code: nextCode,
			lastRunCode: lastRunCodeRef.current,
			preset: nextSelection,
		})
	}, [])

	const setEditorCode = useCallback((nextCode: string, nextSelection: PlaygroundSelection) => {
		codeRef.current = nextCode
		selectionRef.current = nextSelection
		setSelection(nextSelection)
		setDirty(nextCode !== lastRunCodeRef.current)
		savePlayground({
			code: nextCode,
			lastRunCode: lastRunCodeRef.current,
			preset: nextSelection,
		})
		editorRef.current?.setValue(nextCode)
	}, [])

	const run = useCallback(async () => {
		const source = codeRef.current
		try {
			const emitted = await editorModuleRef.current?.transpilePlaygroundTypeScript(source)
			const nextSchema = emitted ? evaluateSchemaModule(emitted) : compileSchemaFallback(source)
			setSchema(nextSchema)
			lastRunCodeRef.current = source
			setRevision((value) => value + 1)
			setError(undefined)
			setDirty(false)
			setStatus('Schema 已运行，表单与结果已更新。')
			savePlayground({
				code: source,
				lastRunCode: source,
				preset: selectionRef.current,
			})
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : 'Schema 执行失败')
		}
	}, [])

	const formOptions = useMemo(() => {
		const defaults: unknown = v.getDefaults(schema)
		return { defaultValues: isRecord(defaults) ? defaults : {} }
	}, [schema])

	return (
		<MantineThemeProvider>
			<div id="configuration-playground" className="configuration-playground-shell">
				<Title order={1} size="h2">
					配置 Playground
				</Title>

				<AutoForm
					schema={schema}
					formOptions={formOptions}
					resetKey={revision}
					formProps={{ className: 'configuration-playground-form' }}
				>
					<div className="configuration-playground-layout">
						<Tabs
							className="configuration-playground-pane configuration-playground-editor-pane"
							defaultValue="schema"
							keepMounted
							keepMountedMode="display-none"
						>
							<Tabs.List aria-label="配置 Playground 视图">
								<Tabs.Tab value="schema">Schema</Tabs.Tab>
								<Tabs.Tab value="values">Input / Output</Tabs.Tab>
							</Tabs.List>
							<Tabs.Panel value="schema" className="configuration-playground-schema-panel" pt="sm">
								<Group gap={8}>
									<Select
										aria-label="Config 预设"
										data={[
											{ value: 'custom', label: '自定义', disabled: true },
											...Object.entries(presets).map(([value, preset]) => ({
												value,
												label: preset.label,
											})),
										]}
										value={selection}
										onChange={(value) => {
											if (value && isPresetId(value)) setEditorCode(presets[value].code, value)
										}}
										w={130}
									/>
									<Button
										variant="default"
										disabled={!dirty}
										onClick={() => {
											const presetId = Object.entries(presets).find(
												([, preset]) => preset.code === lastRunCodeRef.current,
											)?.[0]
											setEditorCode(
												lastRunCodeRef.current,
												presetId && isPresetId(presetId) ? presetId : 'custom',
											)
											setError(undefined)
											setStatus('已撤销未运行的修改，表单保持不变。')
										}}
									>
										撤销未运行修改
									</Button>
									<Button
										disabled={!dirty}
										title="快捷键：Cmd/Ctrl + Enter"
										onClick={() => void run()}
									>
										运行 schema
									</Button>
								</Group>
								<div className="configuration-playground-editor-frame relative overflow-hidden rounded-lg border">
									{EditorComponent ? (
										<EditorComponent
											initialValue={codeRef.current}
											theme={editorTheme}
											editorRef={editorRef}
											onChange={handleEditorChange}
											onRun={() => void run()}
											onReady={() => setEditorReady(true)}
											onError={(message) => setError(message)}
										/>
									) : null}
									{!editorReady ? (
										<div
											aria-live="polite"
											className="configuration-playground-placeholder"
											role="status"
										>
											<div className="configuration-playground-placeholder-status">
												正在激活 TypeScript 编辑器…
											</div>
											{initialHighlightedCode ?? (
												<pre>
													<code>{serviceTemplate}</code>
												</pre>
											)}
										</div>
									) : null}
								</div>
								{error ? (
									<Alert color="red" role="alert">
										{error}
									</Alert>
								) : null}
								<Text
									size="xs"
									c="dimmed"
									aria-live="polite"
									title="草稿仅保存在当前浏览器，不会发送到服务端。"
								>
									{dirty ? '代码有未运行的修改，按 Cmd/Ctrl + Enter 或点击运行更新表单。' : status}
								</Text>
							</Tabs.Panel>
							<Tabs.Panel value="values" pt="sm">
								<ValueInspector schema={schema} />
							</Tabs.Panel>
						</Tabs>

						<Stack
							className="configuration-playground-pane configuration-playground-preview-pane"
							gap="sm"
						>
							<Group justify="space-between" gap="xs">
								<Title order={2} size="h4">
									生成的表单
								</Title>
								<AutoForm.Actions>
									{({ reset, dirty: formDirty }) => (
										<Button variant="subtle" disabled={!formDirty} onClick={() => reset()}>
											恢复默认值
										</Button>
									)}
								</AutoForm.Actions>
							</Group>

							<AutoForm.Fields />
						</Stack>
					</div>
				</AutoForm>
			</div>
		</MantineThemeProvider>
	)
}
