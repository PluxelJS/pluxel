# @pluxel/host

组合 Plugin catalog、运行意图、配置与显式服务。`services` 省略时只有 Core 能力；官方组合见[Host 服务](../../docs/host/services.md)。

```ts
import { defineHostApplication, plugin } from '@pluxel/host'
import { MyPlugin } from './plugin.js'

export default defineHostApplication(() => ({ plugins: [plugin(MyPlugin, { autoStart: true })] }))
```

用 `startNode`、`stopNode` 控制本次运行，用 `host.config` 读取和修改节点配置。 [内置插件启停示例](../../docs/host/fixed-plugins.md) · [Host 配置](../../docs/host/configuration.md)

| 入口                     | 用途                                                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 根入口                   | Node 用 `startHost(application, inputs?)` 启动 `defineHostApplication`（或便携 `defineApplication`）声明，用 `runHostApplication({ entry, startup, sharedPackages? })` 加载托管入口 |
| `/application`           | 跨运行时用 `defineApplication(({ env }) => …)` 和 `plugin()` 选择插件和服务，声明服务安装                                                                                           |
| `/embedded`              | `startEmbeddedHost(application, inputs?)` 由应用启动和关闭 Host，供页面、Worker、LLRT 和 RN 使用，支持 ZenFS 挂载                                                                   |
| `/cloudflare`            | `await startWorkerHost(application)` 在模块求值时启动固定应用，`createWorkerHost(application)` 在首次事件中启动。用 `worker.run(event, callback)` 借用根                            |
| `@pluxel/agent-sdk/host` | Script 类型与借用 Host 的 `createScriptScope`。[Agent SDK](../../docs/development/agent-sdk.md)                                                                                     |
| `/sources`               | `PluginSource`、producer 检查 `requirePluginSource()` 和 consumption policy                                                                                                         |
| `/config-yaml`           | 规范 YAML 部署文档读写（`parseConfigYaml` / `stringifyConfigYaml`）与原生类型标签                                                                                                   |
| `/script-control`        | 外部控制客户端与脚本控制目标契约类型                                                                                                                                                |
| `/internal/protocol`     | 框架共享的无 IO 执行和更新协议                                                                                                                                                      |

从旧版本升级时，把 `@pluxel/host/browser` 的导入路径改为 `@pluxel/host/embedded`。把启动参数中的 `coreConfig` 移入应用工厂的返回值。旧的顶层 `inputMode` 分别迁移到 `config.mode` 和 `policy.mode`。

Node 的 `createHost()` 与嵌入式的 `createEmbeddedHost()` 接受已求值的 plugins。先 `start()`，退出时等待幂等 `close()`。借用的 storage backend 由提供方关闭。 [Host 的生命周期](../../docs/host/configuration.md#独立轻量-host)

`runHostApplication({ entry, startup, sharedPackages })` 接收预编译入口路径，在共享绑定内求值默认工厂与固定 imports，再一次扫描来源，不创建 watcher。全新 Node launcher 必须在业务闭包首次求值前调用；Node hook 无法证明此前任意缓存依赖的完整绑定。Core/Host 与显式 `sharedPackages` 先检查版本再绑定同一安装，制品通过实际 loaded owner 校验。开发或需要在线消费来源的 Node 服务可显式接入 `@pluxel/host-vite`。Worker 部署与嵌入式引擎更新见[跨平台宿主契约](../../docs/host/runtime-portability.md#开发与交付)。来源 producer 的回执仅确认发布，实际 consumption 为 `next-start` 或 `live`。内部约束见 [HOST](../../engineering/HOST.md)。
