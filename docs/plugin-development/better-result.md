---
title: better-result 共享入口
description: 掌握 Better Result 在本地插件方法、Command 指令与多步可恢复操作中的使用规范。
---

在 TypeScript 开发中，对于预期内可能发生并需要调用方分支处理的业务失败（例如资源不存在、额度不足、权限不匹配等），使用 `Result<T, E>` 类型通常比直接抛出异常更具类型安全性。

Pluxel 核心在 `@pluxel/core/better-result` 子路径下直接导出了 [Better Result](https://better-result.dev/) 的完整运行时 API 与类型，供插件直接使用。

跨插件公开 Result 实例时，提供方和调用方使用同一子入口，通过 `@pluxel/core` peer 共享所选版本，无需额外声明 `better-result` peer。Core peer 范围应包含所用子入口和 API 的最低版本；只导入 Core 主入口不会加载 Better Result。独立安装的双包 ESM/CJS 消费与对象身份检查见 [Core 发行回归](https://github.com/PluxelJS/pluxel/blob/main/packages/core/tests/installed-result.smoke.mjs)。

本地业务方法按恢复需要选择 Result；SDK 原生返回值、部分成功回执及配置的保存/采用状态继续使用各自协议。Host 的[脚本 SDK](../development/scripts.md)成功直接返回值，失败抛出保留领域报告的 `ScriptError`。脚本默认用普通 await 中断失败步骤；原生业务方法自行选择 Result，脚本按该方法的签名处理。只有需要把可恢复失败作为业务值传递、汇总或组合时才使用 Result，从 `@pluxel/core/better-result` 导入。`Plugin.init()` 无法提供能力时仍按生命周期约定失败。

## 场景选型：何时使用 Result

- **常规成功与单一空值**：如果只是查询可能找不到（如缓存未命中），直接返回 `null` 或 `undefined` 最为简洁直观。
- **不可恢复的系统级故障**：例如配置文件格式损坏、依赖服务未安装、底层网络断连，直接抛出常规 `Error`，交由框架生命周期或全局错误处理器接管。
- **预期的业务分支失败**：当调用方需要根据明确的错误类型做出差异化动作（例如提示用户重试、走备用分支），建议使用 `Result<T, E>` 返回类型。
- **Command 指令执行**：独立命令和 Host 登记的业务命令在进程内返回 `Result`，区分业务拒绝与参数校验失败。

## 基础用法：返回与处理错误

提供方用 `TaggedError` 定义可分支处理的业务错误。调用方先检查 `res.isErr()`，再根据错误类的 `.is()` 或 `_tag` 处理，并提前返回。

```ts twoslash
import { Result, TaggedError } from '@pluxel/core/better-result'

export class NotFoundError extends TaggedError('NotFoundError')<{ id: string; message: string }> {}

export async function fetchUser(id: string): Promise<Result<{ name: string }, NotFoundError>> {
	if (id === 'anonymous') {
		return Result.err(new NotFoundError({ id, message: '用户不存在' }))
	}
	return Result.ok({ name: 'Alice' })
}

export async function greetUser(id: string) {
	const res = await fetchUser(id)
	if (res.isErr()) {
		return `找不到用户 ${res.error.id}`
	}
	return `你好，${res.value.name}`
}
```

<span id="组合多个可能失败的步骤resultgen"></span>

## 组合多个可能失败的步骤

按执行顺序等待每一步，有失败就把错误传回调用方。

```ts no-twoslash
import { Result } from '@pluxel/core/better-result'

async function registerAccount(input: AccountInput) {
	const validated = await validateInput(input)
	if (validated.isErr()) return Result.err(validated.error)

	const available = await ensureNotRegistered(validated.value.email)
	if (available.isErr()) return Result.err(available.error)

	return createDbRecord(validated.value)
}
```

提前返回会停止后续步骤。已提交的修改依业务协议保留。Better Result 也提供 `Result.gen` 串联 Result 和 `.match()` 进行模式匹配。

## Command 指令中的使用

命令处理函数返回 `Result`。通用业务拒绝可用 `@pluxel/commands` 的 `CommandRejectedError`，并给出稳定的 `reason`。

```ts no-twoslash
import { CommandRejectedError, defineCommand, Result } from '@pluxel/commands'
import { Type, obj } from '@pluxel/commands/typebox'

export const readNoteCommand = defineCommand({
	name: 'notes.read',
	description: '读取指定笔记的内容',
	input: obj({ id: Type.String() }),
	execute({ id }) {
		if (id !== 'demo') {
			return Result.err(
				new CommandRejectedError({
					reason: 'not_found',
					message: `找不到笔记 ${id}`,
				}),
			)
		}
		return Result.ok({ id, title: '示例笔记' })
	},
})
```

Host 命令可以在静态定义中用 `errors: [ProjectNotFound]` 声明领域错误类。像报表导出一样，处理函数可直接返回业务方法的 Result，进程内调用方取得原错误实例。[报表定义与执行](../plugins/permissions.md#在业务方法中裁决)

## 官方插件示例

现有调用方展示了两种边界：

- 客户查询通过 `ctx.wretch` 把 404 转为 `CustomerNotFound`，再由另一个 Plugin 的 HTTP route 返回普通 JSON 与 404 响应。其他 HTTP、网络及生命周期错误按原契约报告。 [出站 HTTP 示例](https://github.com/PluxelJS/pluxel/blob/main/projects/plugin-host/src/demo/PluginOutboundHttpDemo.ts)
- [Auth credential preparation](https://github.com/PluxelJS/plugins/blob/main/auth/src/credential-provisioning.ts) 在内部组合输入、账户与凭据校验，公开方法继续返回领域 DTO，Workbench 不接收 Result 实例。

## 跨进程与 RPC 边界

`Result` 实例主要用于同一进程内的强类型插件调用。当需要将结果传输给前端界面（Workbench）或外部 HTTP 请求时，应当在边界处将其转化为标准的数据结构（DTO）或标准的 HTTP 错误码响应，无需直接传输 Result 类原型。

通过导出的 Cap’n Web 业务方法调用命令时，成功直接取得输出值。命令失败由 RPC 拒绝携带公开 DTO，`readCommandFailure(error)` 返回含 `_tag` 的对象。[生成包的调用与错误字段](./commands.md#调用已导出的方法)
