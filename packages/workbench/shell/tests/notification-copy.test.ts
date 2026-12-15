import { notifications } from '@mantine/notifications'
import { createElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { notifyAndRecord, setNotificationCenterPush } from '../src/app/notifications/notifyBridge'

describe('diagnostic notifications', () => {
	let show: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		show = vi.spyOn(notifications, 'show').mockReturnValue('toast-1')
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('keeps failures open and copies the title, message and full diagnostic report', () => {
		const history = vi.fn()
		const cleanup = setNotificationCenterPush(history)
		try {
			notifyAndRecord({
				title: '启动失败',
				message: 'Database aborted',
				color: 'red',
				diagnosticText: 'stack: database.ts:42',
			})
			const payload = show.mock.calls.at(-1)![0] as unknown as {
				autoClose: boolean
				message: ReactElement<{ copyText: string }>
			}
			expect(payload.autoClose).toBe(false)
			expect(payload.message.props.copyText).toBe(
				'启动失败\n\nDatabase aborted\n\nstack: database.ts:42',
			)
			expect(history).toHaveBeenCalledWith(
				expect.objectContaining({ title: '启动失败', message: 'Database aborted' }),
			)
		} finally {
			cleanup()
		}
	})

	it('copies full diagnostics while preserving rich content and its undo action', () => {
		const undoButton = createElement('button', { type: 'button', onClick: vi.fn() }, '恢复原策略')
		const message = createElement('div', null, '2 个 Plugin 的策略已更新', undoButton)
		const receipt = {
			ok: true,
			status: 'applied',
			results: [{ address: 'first', report: 'committed' }],
		}
		const diagnosticText = JSON.stringify(receipt, null, 2)

		notifyAndRecord({ title: '已批量关闭自动启动', message, color: 'green', diagnosticText })

		const payload = show.mock.calls.at(-1)![0] as {
			message: ReactElement<{ message: ReactNode; copyText: string }>
		}
		expect(payload.message.props.copyText).toBe(`已批量关闭自动启动\n\n${diagnosticText}`)
		expect(payload.message.props.message).toBe(message)
	})

	it('forwards serializable navigation action to notification history without leaking it to toast props', () => {
		const history = vi.fn()
		const cleanup = setNotificationCenterPush(history)
		try {
			notifyAndRecord({
				title: 'Plugin 已重启',
				message: 'Accounts East',
				color: 'teal',
				action: { label: '查看插件', href: '/plugins/demo' },
			})
			const toastPayload = show.mock.calls.at(-1)![0] as Record<string, unknown>
			expect(toastPayload).not.toHaveProperty('action')
			expect(history).toHaveBeenCalledWith(
				expect.objectContaining({
					title: 'Plugin 已重启',
					message: 'Accounts East',
					action: { label: '查看插件', href: '/plugins/demo' },
				}),
			)
		} finally {
			cleanup()
		}
	})
})
