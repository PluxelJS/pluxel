import { useEffect, useLayoutEffect, useRef } from 'react'
import { type DocumentEditor, useOptionalWorkbenchDocument } from './document'
import { useOptionalWorkspaceSession } from './workspaceContext'

export interface UseWorkbenchEditorOptions {
	dirty: boolean
	pending: boolean
	/** Synchronous state readers evaluated right after `save()` settles, before React re-renders. */
	getState: () => { hasUnsavedChanges: boolean; token: string | number }
	isWritePending: () => boolean
	/** Optional save handler invoked when the user confirms "Save and continue" on leave. */
	save?: () => void | Promise<void>
	/** Disable registration (e.g. while data is not loaded yet). */
	enabled?: boolean
}

/**
 * Shared bridge between an editable view and Worksplit's document leave/save controller.
 * Reads synchronous refs during leave/save handoff so React 19 state batching cannot block close.
 */
export function useWorkbenchEditor({
	dirty,
	pending,
	getState,
	isWritePending,
	save,
	enabled = true,
}: UseWorkbenchEditorOptions): void {
	const document = useOptionalWorkbenchDocument()
	const session = useOptionalWorkspaceSession()
	const callbacksRef = useRef({ getState, isWritePending, save })
	useLayoutEffect(() => {
		callbacksRef.current = { getState, isWritePending, save }
	})

	useLayoutEffect(() => {
		if (!enabled || !document || !session) return
		const editor: DocumentEditor = {
			getState: () => callbacksRef.current.getState(),
			isWritePending: () => callbacksRef.current.isWritePending(),
			save: () => callbacksRef.current.save?.(),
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
	}, [dirty, pending, enabled, document, session])
}
