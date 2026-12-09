import type { BotPreferences, StoredBot } from './BotWorkspace.contracts'
import type { Store } from '@pluxel/core/store'
import * as v from 'valibot'

const EditableBot = v.strictObject({
	instructions: v.pipe(
		v.string(),
		v.minLength(1),
		v.maxLength(4000),
		v.check((text) => !!text.trim()),
	),
	running: v.boolean(),
})

export interface BotSourceState {
	bots: Record<string, BotPreferences>
	discordNotificationChannels?: Record<string, string>
}

/** Native mutations update memory immediately; Host autosave and shutdown confirm persistence. */
export class BotStore {
	private readonly bots: Map<string, StoredBot>
	constructor(
		bots: readonly StoredBot[],
		private readonly store: Store<BotSourceState>,
		additionalKeys: readonly (keyof BotSourceState)[] = [],
	) {
		this.bots = new Map(bots.map((bot) => [bot.id, Object.freeze({ ...bot })]))
		const state = store.state
		if (
			!state ||
			typeof state !== 'object' ||
			Array.isArray(state) ||
			Object.keys(state).some(
				(key) => key !== 'bots' && !additionalKeys.some((allowed) => allowed === key),
			)
		) {
			throw new TypeError('Bot preferences contain unknown state fields')
		}
		const preferences = v.parse(v.record(v.string(), EditableBot), state.bots)
		for (const id of Object.keys(preferences)) {
			if (!this.bots.has(id)) throw new TypeError(`Bot preferences contain an unknown bot: ${id}`)
		}
	}
	list(): readonly StoredBot[] {
		return [...this.bots.values()].map(
			(bot) =>
				Object.freeze({
					...bot,
					...this.store.state.bots[bot.id],
				}) as StoredBot,
		)
	}
	update(id: string, patch: Partial<BotPreferences>): void {
		const bot = this.bots.get(id)
		if (!bot) throw new Error(`Unknown bot: ${id}`)
		const current = this.store.state.bots[id]
		const next = v.parse(EditableBot, {
			instructions: current?.instructions ?? bot.instructions,
			running: current?.running ?? bot.running,
			...patch,
		})
		this.store.setState((state) => ({ ...state, bots: { ...state.bots, [id]: next } }))
	}
}

export function simulatedBots(source: string): readonly StoredBot[] {
	return [
		{
			id: 'support',
			name: '客服助手',
			account: `${source}-support`,
			group: '客户服务',
			running: true,
			messages: 128,
			unread: 3,
			instructions: '礼貌回答客户的问题，遇到无法确认的情况转交人工。',
		},
		{
			id: 'ops',
			name: source === 'wecom' ? '值班通知' : '社区助手',
			account: `${source}-ops`,
			group: '团队协作',
			running: false,
			messages: 42,
			unread: 0,
			instructions: '汇总团队消息，只发送明确确认的通知。',
		},
	]
}
