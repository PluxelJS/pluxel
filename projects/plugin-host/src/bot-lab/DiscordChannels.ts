import { RpcTarget } from 'capnweb'
import type { Store } from '@pluxel/core/store'
import type { BotSourceState } from './BotStore'
import * as v from 'valibot'
import type { DiscordChannelApi, DiscordChannelChange } from './DiscordBot.workbench'
import type { StoredBot } from './BotWorkspace.contracts'

const ChannelId = v.pipe(v.string(), v.regex(/^[1-9][0-9]{0,19}$/))
const Choices = v.record(v.string(), ChannelId)
const SaveChannel = v.strictObject({
	channelId: v.nullable(ChannelId),
	expectedChannelId: v.nullable(ChannelId),
})

export function validateDiscordChannels(state: BotSourceState, bots: readonly StoredBot[]): void {
	if (state.discordNotificationChannels === undefined) return
	for (const id of Object.keys(v.parse(Choices, state.discordNotificationChannels))) {
		if (!bots.some((bot) => bot.id === id)) throw new Error(`Unknown Discord bot: ${id}`)
	}
}

/** One RPC root edits only the bot selected when its document was opened. */
export class DiscordChannelTarget extends RpcTarget implements DiscordChannelApi {
	constructor(
		private readonly bot: StoredBot,
		private readonly store: Store<BotSourceState>,
		private readonly flush: () => Promise<void>,
	) {
		super()
	}

	async saveDto(input: DiscordChannelChange): ReturnType<DiscordChannelApi['saveDto']> {
		const parsed = v.safeParse(SaveChannel, input)
		if (!parsed.success)
			return {
				ok: false,
				code: 'invalid_input',
				message: '请输入 1–20 位非零开头的频道 ID，或清空此字段。',
			}
		const { channelId, expectedChannelId } = parsed.output
		const current = this.store.state.discordNotificationChannels?.[this.bot.id] ?? null
		if (current !== expectedChannelId && current !== channelId)
			return {
				ok: false,
				code: 'conflict',
				message: '通知频道已在其他文档修改，请重新读取后再保存。',
			}
		if (current !== channelId) {
			this.store.setState((state) => {
				const channels = { ...state.discordNotificationChannels }
				if (channelId === null) delete channels[this.bot.id]
				else channels[this.bot.id] = channelId
				return { ...state, discordNotificationChannels: channels }
			})
		}
		await this.flush()
		return { ok: true }
	}
}
