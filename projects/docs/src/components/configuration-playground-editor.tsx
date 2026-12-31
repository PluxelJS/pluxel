'use client'

import { init, registerLSPProvider } from 'modern-monaco/core'
import type { editor } from 'modern-monaco/editor-core'
import { useEffect, useRef, type MutableRefObject } from 'react'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import typescriptGrammar from 'shiki/langs/typescript.mjs'
import vitesseDarkTheme from 'shiki/themes/vitesse-dark.mjs'
import vitesseLightTheme from 'shiki/themes/vitesse-light.mjs'

export type PlaygroundTheme = 'vitesse-light' | 'vitesse-dark'

export interface PlaygroundEditorHandle {
	getValue(): string
	setValue(value: string): void
}

let tsSetupModulePromise: Promise<typeof import('modern-monaco/lsp/typescript/setup')> | undefined

function loadTypeScriptSetup() {
	tsSetupModulePromise ??= import('modern-monaco/lsp/typescript/setup')
	return tsSetupModulePromise
}

registerLSPProvider('typescript', {
	aliases: ['javascript', 'jsx', 'tsx'],
	import: loadTypeScriptSetup,
})

function getTypeScriptLspOptions() {
	const valibotUrl = new URL('../../.cache/playground-types/valibot.d.ts', import.meta.url).href
	const valibotFormUrl = new URL('../../.cache/playground-types/valibot-form.d.ts', import.meta.url)
		.href

	return {
		importMap: {
			imports: {
				valibot: valibotUrl,
				'valibot-form': valibotFormUrl,
			},
			scopes: {},
		},
		compilerOptions: {
			strict: true,
			lib: ['es2022', 'dom'],
			types: [valibotUrl, valibotFormUrl],
		},
	}
}

const lightTheme = { ...vitesseLightTheme, name: 'vitesse-light' }
const darkTheme = { ...vitesseDarkTheme, name: 'vitesse-dark' }

let monacoPromise: ReturnType<typeof init> | undefined

function initPlaygroundMonaco(defaultTheme: PlaygroundTheme) {
	globalThis.MonacoEnvironment ??= {}
	Object.assign(globalThis.MonacoEnvironment, { useBuiltinLSP: false })

	monacoPromise ??= init({
		defaultTheme: defaultTheme === 'vitesse-dark' ? darkTheme : lightTheme,
		themes: [lightTheme, darkTheme],
		langs: [typescriptGrammar],
		engine: createJavaScriptRegexEngine(),
		lsp: {
			typescript: getTypeScriptLspOptions(),
		},
	})
	return monacoPromise
}

export async function transpilePlaygroundTypeScript(source: string): Promise<string | undefined> {
	if (!tsSetupModulePromise) return undefined
	const setupModule = await tsSetupModulePromise
	return setupModule.transpileTypeScript(source)
}

export interface PlaygroundMonacoEditorProps {
	initialValue: string
	theme: PlaygroundTheme
	editorRef: MutableRefObject<PlaygroundEditorHandle | null>
	onChange: (value: string) => void
	onRun: () => void
	onReady: () => void
	onError: (message: string) => void
}

export function PlaygroundMonacoEditor({
	initialValue,
	theme,
	editorRef,
	onChange,
	onRun,
	onReady,
	onError,
}: PlaygroundMonacoEditorProps) {
	const containerRef = useRef<HTMLDivElement>(null)
	const monacoRef = useRef<Awaited<ReturnType<typeof init>> | null>(null)
	const initialValueRef = useRef(initialValue)
	const themeRef = useRef(theme)
	const onChangeRef = useRef(onChange)
	const onRunRef = useRef(onRun)
	const onReadyRef = useRef(onReady)
	const onErrorRef = useRef(onError)

	onChangeRef.current = onChange
	onRunRef.current = onRun
	onReadyRef.current = onReady
	onErrorRef.current = onError
	themeRef.current = theme

	useEffect(() => {
		let disposed = false
		let model: editor.ITextModel | undefined
		let editorInstance: editor.IStandaloneCodeEditor | null = null

		async function mountEditor() {
			if (!containerRef.current) return
			const monaco = await initPlaygroundMonaco(themeRef.current)
			if (disposed || !containerRef.current) return

			monacoRef.current = monaco
			monaco.editor.setTheme(themeRef.current)
			model = monaco.editor.createModel(
				initialValueRef.current,
				'typescript',
				monaco.Uri.parse('file:///configuration-playground.ts'),
			)
			editorInstance = monaco.editor.create(containerRef.current, {
				ariaLabel: 'Valibot 配置 Schema 编辑器',
				automaticLayout: true,
				fontSize: 14,
				minimap: { enabled: false },
				padding: { top: 14 },
				scrollBeyondLastLine: false,
				tabSize: 2,
				theme: themeRef.current,
			})
			editorInstance.setModel(model)
			editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
				onRunRef.current()
			})
			editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
				onRunRef.current()
			})
			editorRef.current = {
				getValue: () => editorInstance?.getValue() ?? initialValueRef.current,
				setValue: (value: string) => {
					initialValueRef.current = value
					if (editorInstance && editorInstance.getValue() !== value) {
						editorInstance.setValue(value)
					}
				},
			}
			editorInstance.onDidChangeModelContent(() => {
				if (!editorInstance) return
				const nextValue = editorInstance.getValue()
				initialValueRef.current = nextValue
				onChangeRef.current(nextValue)
			})
			onReadyRef.current()
		}

		void mountEditor().catch((cause) => {
			if (!disposed) {
				onErrorRef.current(cause instanceof Error ? cause.message : '编辑器加载失败')
			}
		})

		return () => {
			disposed = true
			editorRef.current = null
			editorInstance?.dispose()
			model?.dispose()
		}
	}, [editorRef])

	useEffect(() => {
		monacoRef.current?.editor.setTheme(theme)
	}, [theme])

	return <div ref={containerRef} className="configuration-playground-editor" />
}
