import { completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { yaml } from '@codemirror/lang-yaml'
import {
	bracketMatching,
	foldGutter,
	foldKeymap,
	HighlightStyle,
	indentOnInput,
	indentUnit,
	syntaxHighlighting,
} from '@codemirror/language'
import { lintGutter, setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState } from '@codemirror/state'
import {
	drawSelection,
	EditorView,
	highlightActiveLine,
	highlightActiveLineGutter,
	highlightSpecialChars,
	keymap,
	lineNumbers,
	placeholder as cmPlaceholder,
} from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { useEffect, useRef, type MutableRefObject } from 'react'
import type { PluginConfigSection } from './usePluginConfig'
import { createYamlSchemaExtensions } from './yamlCompletion'
import type { YamlDiagnostic } from './yamlDiagnostics'

export type YamlCodeEditorHandle = {
	focus(): void
	jumpTo(offset: number): void
	insertSnippet(snippet: string): void
}

export type YamlCodeEditorProps = {
	value: string
	readOnly?: boolean
	diagnostics?: readonly YamlDiagnostic[]
	sections?: readonly PluginConfigSection[]
	placeholder?: string
	ariaLabel?: string
	onChange?: (value: string) => void
	onSave?: () => void
	editorRef?: MutableRefObject<YamlCodeEditorHandle | null>
	className?: string
}

const yamlHighlightStyle = HighlightStyle.define([
	{ tag: [t.propertyName, t.attributeName], color: 'var(--plx-code-key)' },
	{ tag: [t.string, t.special(t.string)], color: 'var(--plx-code-string)' },
	{ tag: [t.number, t.integer, t.float], color: 'var(--plx-code-number)' },
	{ tag: [t.bool, t.atom], color: 'var(--plx-code-bool)' },
	{ tag: [t.null, t.keyword], color: 'var(--plx-code-null)' },
	{
		tag: [t.typeName, t.tagName, t.meta, t.labelName],
		color: 'var(--plx-code-tag)',
		fontWeight: '600',
	},
	{ tag: [t.comment, t.lineComment], color: 'var(--plx-code-comment)', fontStyle: 'italic' },
	{ tag: [t.punctuation, t.separator, t.brace, t.squareBracket], color: 'var(--plx-code-punct)' },
])

const pluxelEditorTheme = EditorView.theme({
	'&': {
		backgroundColor: 'var(--mantine-color-body)',
		color: 'var(--mantine-color-text)',
		fontFamily: 'var(--mantine-font-family-monospace)',
		fontSize: '12.5px',
		height: '100%',
	},
	'&.cm-focused': {
		outline: 'none',
	},
	'.cm-scroller': {
		fontFamily: 'var(--mantine-font-family-monospace)',
		lineHeight: '1.6',
		overflow: 'auto',
	},
	'.cm-content': {
		caretColor: 'var(--mantine-primary-color-filled)',
		padding: '8px 0',
	},
	'.cm-line': {
		padding: '0 12px',
	},
	'.cm-gutters': {
		backgroundColor: 'var(--plx-raised)',
		borderRight: '1px solid var(--plx-border)',
		color: 'var(--mantine-color-dimmed)',
		userSelect: 'none',
	},
	'.cm-activeLine': {
		backgroundColor: 'color-mix(in srgb, var(--plx-hover-bg) 72%, transparent)',
	},
	'.cm-activeLineGutter': {
		backgroundColor: 'var(--plx-hover-bg)',
		color: 'var(--mantine-color-text)',
	},
	'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
		backgroundColor: 'var(--plx-selected-bg) !important',
	},
	'.cm-matchingBracket': {
		backgroundColor: 'var(--plx-selected-bg)',
		outline: '1px solid var(--plx-selected-border)',
	},
	'.cm-foldPlaceholder': {
		backgroundColor: 'var(--plx-raised)',
		border: '1px solid var(--plx-border)',
		color: 'var(--mantine-color-dimmed)',
		padding: '0 4px',
		borderRadius: '3px',
	},
	'.cm-tooltip': {
		backgroundColor: 'var(--mantine-color-body)',
		border: '1px solid var(--plx-border)',
		borderRadius: 'var(--mantine-radius-sm)',
		boxShadow: 'var(--mantine-shadow-sm)',
		color: 'var(--mantine-color-text)',
	},
	'.cm-tooltip-lint': {
		fontFamily: 'var(--mantine-font-family)',
		fontSize: '12px',
	},
	'.cm-tooltip-autocomplete': {
		fontFamily: 'var(--mantine-font-family)',
		fontSize: '12px',
	},
	'.cm-tooltip-autocomplete > ul': {
		fontFamily: 'var(--mantine-font-family-monospace)',
		maxHeight: '220px',
	},
	'.cm-tooltip-autocomplete > ul > li[aria-selected]': {
		backgroundColor: 'var(--plx-selected-bg)',
		color: 'var(--mantine-color-text)',
	},
	'.cm-completionDetail': {
		color: 'var(--mantine-color-dimmed)',
		fontStyle: 'normal',
		marginLeft: '8px',
	},
	'.cm-completionInfo': {
		backgroundColor: 'var(--mantine-color-body)',
		border: '1px solid var(--plx-border)',
		borderRadius: 'var(--mantine-radius-sm)',
		color: 'var(--mantine-color-text)',
		fontFamily: 'var(--mantine-font-family)',
		fontSize: '12px',
		padding: '6px 10px',
	},
	'.cm-diagnostic': {
		padding: '4px 8px',
	},
	'.cm-diagnostic-error': {
		borderLeft: '3px solid var(--mantine-color-red-filled)',
	},
	'.cm-diagnostic-warning': {
		borderLeft: '3px solid var(--mantine-color-yellow-filled)',
	},
	'.cm-lintRange-error': {
		backgroundImage: 'none',
		textDecoration: 'wavy underline var(--mantine-color-red-filled)',
		textUnderlineOffset: '2px',
	},
	'.cm-lintRange-warning': {
		backgroundImage: 'none',
		textDecoration: 'wavy underline var(--mantine-color-yellow-filled)',
		textUnderlineOffset: '2px',
	},
	'.cm-panels': {
		backgroundColor: 'var(--plx-raised)',
		borderColor: 'var(--plx-border)',
		color: 'var(--mantine-color-text)',
	},
	'.cm-search': {
		fontFamily: 'var(--mantine-font-family)',
		fontSize: '12px',
	},
	'.cm-textfield': {
		backgroundColor: 'var(--mantine-color-body)',
		border: '1px solid var(--mantine-color-default-border)',
		borderRadius: 'var(--mantine-radius-xs)',
		color: 'var(--mantine-color-text)',
	},
	'.cm-button': {
		backgroundImage: 'none',
		backgroundColor: 'var(--mantine-color-body)',
		border: '1px solid var(--mantine-color-default-border)',
		borderRadius: 'var(--mantine-radius-xs)',
		color: 'var(--mantine-color-text)',
	},
})

function toCmDiagnostics(docLength: number, diagnostics: readonly YamlDiagnostic[]): Diagnostic[] {
	return diagnostics.map((diag) => {
		const from = Math.max(0, Math.min(diag.from, docLength))
		const to = Math.max(from, Math.min(diag.to, docLength))
		return {
			from,
			to,
			severity: diag.severity,
			source: diag.source === 'schema' ? 'Schema' : 'YAML',
			message: diag.message,
		}
	})
}

const EMPTY_DIAGNOSTICS: readonly YamlDiagnostic[] = []
const EMPTY_SECTIONS: readonly PluginConfigSection[] = []

export default function YamlCodeEditor({
	value,
	readOnly = false,
	diagnostics = EMPTY_DIAGNOSTICS,
	sections = EMPTY_SECTIONS,
	placeholder = '# YAML…',
	ariaLabel = 'YAML',
	onChange,
	onSave,
	editorRef,
	className,
}: YamlCodeEditorProps) {
	const hostRef = useRef<HTMLDivElement | null>(null)
	const viewRef = useRef<EditorView | null>(null)
	const readOnlyCompartment = useRef(new Compartment())
	const schemaCompartment = useRef(new Compartment())
	const onChangeRef = useRef(onChange)
	const onSaveRef = useRef(onSave)
	onChangeRef.current = onChange
	onSaveRef.current = onSave

	useEffect(() => {
		const host = hostRef.current
		if (!host) return

		const state = EditorState.create({
			doc: value,
			extensions: [
				lineNumbers(),
				highlightActiveLineGutter(),
				highlightSpecialChars(),
				history(),
				foldGutter(),
				drawSelection(),
				indentOnInput(),
				indentUnit.of('  '),
				bracketMatching(),
				highlightActiveLine(),
				highlightSelectionMatches(),
				lintGutter(),
				yaml(),
				syntaxHighlighting(yamlHighlightStyle),
				pluxelEditorTheme,
				cmPlaceholder(placeholder),
				EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
				keymap.of([
					{
						key: 'Mod-s',
						preventDefault: true,
						run: () => {
							onSaveRef.current?.()
							return true
						},
					},
					...completionKeymap,
					indentWithTab,
					...defaultKeymap,
					...historyKeymap,
					...searchKeymap,
					...foldKeymap,
				]),
				schemaCompartment.current.of(readOnly ? [] : createYamlSchemaExtensions(sections)),
				readOnlyCompartment.current.of([
					EditorState.readOnly.of(readOnly),
					EditorView.editable.of(!readOnly),
				]),
				EditorView.updateListener.of((update) => {
					if (update.docChanged) {
						onChangeRef.current?.(update.state.doc.toString())
					}
				}),
			],
		})

		const view = new EditorView({ state, parent: host })
		viewRef.current = view

		if (editorRef) {
			editorRef.current = {
				focus() {
					view.focus()
				},
				jumpTo(offset: number) {
					const pos = Math.max(0, Math.min(offset, view.state.doc.length))
					view.dispatch({
						selection: { anchor: pos },
						effects: EditorView.scrollIntoView(pos, { y: 'center' }),
					})
					view.focus()
				},
				insertSnippet(snippet: string) {
					const { from, to } = view.state.selection.main
					view.dispatch({
						changes: { from, to, insert: snippet },
						selection: { anchor: from + snippet.length },
						scrollIntoView: true,
					})
					view.focus()
				},
			}
		}

		return () => {
			if (editorRef) editorRef.current = null
			viewRef.current = null
			view.destroy()
		}
		// Mount once per editor host; dynamic props sync via dedicated effects below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])

	useEffect(() => {
		const view = viewRef.current
		if (!view) return
		const current = view.state.doc.toString()
		if (current === value) return
		view.dispatch({
			changes: { from: 0, to: current.length, insert: value },
		})
	}, [value])

	useEffect(() => {
		const view = viewRef.current
		if (!view) return
		view.dispatch({
			effects: readOnlyCompartment.current.reconfigure([
				EditorState.readOnly.of(readOnly),
				EditorView.editable.of(!readOnly),
			]),
		})
	}, [readOnly])

	useEffect(() => {
		const view = viewRef.current
		if (!view) return
		view.dispatch({
			effects: schemaCompartment.current.reconfigure(
				readOnly ? [] : createYamlSchemaExtensions(sections),
			),
		})
	}, [readOnly, sections])

	useEffect(() => {
		const view = viewRef.current
		if (!view) return
		view.dispatch(setDiagnostics(view.state, toCmDiagnostics(view.state.doc.length, diagnostics)))
	}, [diagnostics])

	return <div ref={hostRef} className={className ?? 'plx-yamlEditor__cmHost'} />
}
