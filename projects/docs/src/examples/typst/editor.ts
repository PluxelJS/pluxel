import { TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import '@pluxel/plugin-typst/tiptap/style.css'

export { TypstSourceEditor } from '@pluxel/plugin-typst/tiptap/react'

export function selectBlock(view: EditorView, from: number) {
	view.dispatch(
		view.state.tr
			.setSelection(TextSelection.near(view.state.doc.resolve(from)))
			.setMeta('typst-navigation', true)
			.scrollIntoView(),
	)
	view.focus()
}
