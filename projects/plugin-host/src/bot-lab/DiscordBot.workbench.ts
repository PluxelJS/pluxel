import { definePluginRef } from '@pluxel/core'
import type { RpcTarget } from 'capnweb'
import { workbench } from '@pluxel/workbench'
import type { DiscordBotPlugin } from './BotSources'

const DiscordBotRef = definePluginRef<DiscordBotPlugin>()

export type DiscordChannelChange = Readonly<{
	channelId: string | null
	expectedChannelId: string | null
}>
export interface DiscordChannelState {
	name: string
	channelId: string | null
}

export interface DiscordChannelApi extends RpcTarget {
	saveDto(
		input: DiscordChannelChange,
	): Promise<{ ok: true } | { ok: false; code: 'invalid_input' | 'conflict'; message: string }>
}

export const DiscordBotWorkbench = workbench.define({
	owner: DiscordBotRef,
	moduleUrl: import.meta.url,
	entries: {
		editor: workbench.stateView<DiscordChannelState, DiscordChannelApi>({
			renderer: './ui/discord-channel.tsx',
			placement: {
				kind: 'route',
				path: '/discord/bots/:bot',
				title: 'Discord 通知频道',
				icon: 'brand-discord',
			},
		}),
	},
})
