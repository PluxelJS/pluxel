import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type PluginNodeAddress } from '@pluxel/core'
import {
	type ConfigResult,
	type ConfigValidationErrors,
	type ConfigResultOk,
} from '@pluxel/services/management/client'

import { notifyAndRecord } from '../../notifications/notifyBridge'
import { isCurrentConfigWrite, writePluginConfig } from './usePluginConfig'

type ConfigSaveVariables = {
	request: () => Promise<ConfigResult>
	onValidation: (errors: ConfigValidationErrors) => void
	onSaved: (result: ConfigResultOk) => void
	onConflict: () => void
	sectionCount: number
	all: boolean
}

/** Owns the write lifecycle; callers retain responsibility for their submitted draft snapshots. */
export function useConfigSave({ owner }: { owner: PluginNodeAddress }) {
	const queryClient = useQueryClient()

	return useMutation({
		retry: false,
		mutationFn: ({ request }: ConfigSaveVariables) =>
			writePluginConfig(queryClient, owner, request),
		onSuccess: (result, { onValidation, onSaved, onConflict, sectionCount, all }) => {
			if (result.ok === false) {
				if (result.code === 'validation_failed') onValidation(result.errors)
				if (result.code === 'revision_conflict') onConflict()
				notifyAndRecord({
					title: all ? '全部保存失败' : '提交失败',
					message: result.message ?? result.code ?? '未知错误',
					color: 'red',
				})
				return
			}

			if (isCurrentConfigWrite(queryClient, owner, result)) onSaved(result)
			const retention =
				result.persistence.status === 'confirmed' ? result.persistence.retention : undefined
			const persistenceMessage =
				retention === 'session'
					? '本次会话已更新，重建宿主后不保留。'
					: retention === 'unknown'
						? '写入已确认，跨重启保留能力由宿主后端决定。'
						: ''
			const shadowed =
				result.shadowedPaths.length > 0 ? '部分保存值被声明覆盖，当前生效值保持其来源规则。' : ''
			const applicationMessage =
				result.application === 'saved-not-applied'
					? (result.applyFailure?.message ?? '运行中的插件尚未采用当前目标配置。')
					: result.application === 'deferred'
						? '目标配置将在插件启动时采用。'
						: '目标配置已被当前插件采用。'
			notifyAndRecord({
				title:
					result.persistence.status === 'unchanged'
						? '保存输入未改变'
						: retention === 'session'
							? '会话配置已更新'
							: result.application === 'saved-not-applied'
								? '配置已保存，但尚未应用'
								: all
									? `已保存 ${sectionCount} 个配置分区`
									: '配置已保存',
				message: [persistenceMessage, shadowed, applicationMessage].filter(Boolean).join(' '),
				color: result.application === 'saved-not-applied' || shadowed ? 'yellow' : 'green',
			})
		},
		onError: (cause, { all }) => {
			notifyAndRecord({
				title: all ? '全部保存失败' : '提交失败',
				message: cause instanceof Error ? cause.message : '无法连接运行时',
				color: 'red',
			})
		},
	})
}
