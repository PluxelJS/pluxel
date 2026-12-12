import { useEffect, useLayoutEffect, useRef } from 'react'
import { type DocumentEditor, useOptionalWorkbenchDocument } from './document'
import { useOptionalWorkspaceSession } from './workspaceContext'

export interface UseWorkbenchEditorOptions {
	dirty: boolean
	pending: boolean
	/** Change token that increments whenever dirty/pending facts change. */
	token: string | number
	/** Optional save handler invoked when the user confirms "Save and continue" on leave. */
	save?: () => void | Promise<void>
	/** Disable registration (e.g. while data is not loaded yet). */
	enabled?: boolean
}

/**
 * Shared bridge between an editable view and Worksplit's document leave/save controller.
 * Replaces divergent ref/token/revision plumbing across ConfigForm, ConfigYamlEditor, and OutboundHttpEditor.
 */
export function useWorkbenchEditor({
	dirty,
	pending,
	token,
	save,
	enabled = true,
}: UseWorkbenchEditorOptions): void {
	const document = useOptionalWorkbenchDocument()
	const session = useOptionalWorkspaceSession()
	const stateRef = useRef({ dirty, pending, token, save })
	stateRef.current = { dirty, pending, token, save }

	useLayoutEffect(() => {
		if (!enabled || !document || !session) return
		const editor: DocumentEditor = {
			getState: () => ({
				hasUnsavedChanges: stateRef.current.dirty,
				token: stateRef.current.token,
			}),
			isWritePending: () => stateRef.current.pending,
			save: () => stateRef.current.save?.(),
		}
		document.state.editor = editor
		session.notifyContentState()
		return () => {
			if (document.state.editor === editor) {
				document.state.editor = undefined
				session.notifyContentState()
			}
		}
	}, [document, session, enabled])

	useEffect(() => {
		if (!enabled || !document || !session) return
		session.notifyContentState()
	}, [dirty, pending, token, enabled, document, session])
}
