# 文件化插件配置与 TinyBase 的职责

建议在文件型部署中用一份 `pluxel.yaml` 声明插件节点、持久 fork 和原始配置。插件可以用 TinyBase 持久化由它在运行中管理的小型业务设置。三个 Telegram bot 的场景同时需要启动前可查看的清单和逐个轮换凭据的能力。

## 部署声明与写入

当前 Host 默认把托管配置写入 `config.json`，把 fork 的部署选择、自动启动和依赖选择等策略写入 `state.json`。代码声明已经可以在同一个节点下写 `forks` 和 `config`，管理端创建 fork 和保存其配置则调用不同操作。Cordis Loader 把实例 ID、插件实现和配置放在同一个条目中。Koishi 的启动器允许从配置界面写回同一份文件。 [当前存储](../CONFIG.md#存储与创建边界) · [fork 创建](../../packages/host/src/forks.ts#L104-L139) · [Cordis Loader](https://github.com/cordiverse/cordis/blob/v4.0.0-rc.14/packages/loader/src/config/entry.ts#L8-L15) · [Koishi 配置](https://koishi.chat/zh-CN/guide/develop/config#修改配置文件)

- 停机时也能枚举节点和 fork，准备启动所需的输入，并用文件 diff 审查变更。节点沿用现有 canonical address，便于从文件定位到 Workbench 和 SDK 里的同一个目标。 [节点地址](../PLUGIN_IDENTITY.md#plugin-node-reference)
- 新建持久 fork 时，把身份、初始配置和启动策略作为一个候选提交。Host 校验候选后一次写入声明，再协调运行图与实例采用。如果校验失败，保留文件和当前有效配置，报告出错的节点和字段。
- Workbench 和 SDK 的部署配置操作由 Host 写入同一份文件。在线读取返回文件及字段路径、有效输入的覆盖来源和实例采用结果，调用方可据此核对自己改的值。

`app.ts` 负责装配可用实现、服务、后端和显式部署覆盖。Host 读取 YAML 的原始输入，合并覆盖后由插件的 Valibot 或其他 Standard Schema 校验、补默认，再注入已验证的输出。文件用 YAML 1.2 表达当前配置允许的可移植数据树，保存原始输入，像 `"00123"` 一类带前导零的 ID 用字符串表示。 [现行配置合成与校验](../CONFIG.md#static-startup-config) · [YAML 1.2 Core Schema](https://yaml.org/spec/1.2.2/#103-core-schema)

## 配置与业务状态的归属

选择依据是事实由谁修改、何时必须可读，以及需要怎样的持久化。可热更新的字段也可以属于部署配置。插件启动时也可以读取 TinyBase 中已有的业务设置。

| 事实                                             | 权威来源                | Telegram 示例                                                        |
| ------------------------------------------------ | ----------------------- | -------------------------------------------------------------------- |
| 部署方决定、启动前要可审查的声明                 | Host 读取的 YAML        | 预先配好的 bot ID、各 bot 的凭据引用、宿主节点的自启策略             |
| 插件运行中由业务操作维护的少量持久记录           | 插件领域接口与 TinyBase | 操作员编辑的回复偏好、暂停标志，或用户在 Workbench 中增删的 bot 目录 |
| 凭据值                                           | Vault 或部署凭据绑定    | 每个 bot 独立的 Telegram token                                       |
| 活动资源和当前观测结果                           | 插件实例                | 正在运行的轮询连接、实际采用的凭据修订、最近一次连接错误             |
| 高基数、高写入量或有跨 Host 写入一致性要求的数据 | 数据库或相应的业务后端  | 消息历史、大量订阅、多个 Host 共写的任务记录                         |

同一个事实选定一个持久写入点。例如，YAML 里由部署者维护的 bot 清单可以搭配 TinyBase 中按 bot ID 保存的回复偏好。如果 bot 的增删属于应用内操作，目录本身可以由 TinyBase 持有。TinyBase 每次保存写完整快照，按节点的总量和写入频率判断是否合适。向调用方确认保存前等待 `flush()`，需要跨重启恢复时使用 `durable: true` 和相应的持久后端。 [TinyBase 快照与预算](../TINYBASE.md#快照与预算) · [自动保存与写入确认](../../docs/plugin-development/tinybase.md#自动保存与写入确认)

## 三个 Telegram bot 如何独立更新

配置会在插件 `init()` 前注入。当前 `configs.onUpdate()` 也允许运行中的插件应用新配置，缺少监听器时报告 `saved-not-applied`，下次启动可采用已保存值。如果三份连接都随同一个插件运行代创建和释放，重启该运行代会重建三份连接。逐个切换连接由持有连接生命周期的代码完成。 [配置采用](../CONFIG.md#保存与应用) · [更新监听器](../../docs/plugin-development/configuration.md#让运行中的-plugin-接收配置更新)

对于部署前已知的三个 bot，建议用一个 Telegram 插件节点和一份按 bot ID 索引的清单。下面是文件形状示意，`bots` 和 `tokenKey` 由应用的插件 schema 定义。

```yaml
pluginNodes:
  - definition: 'package:example-telegram::TelegramPlugin'
    autoStart: true
    config:
      bots:
        support: { tokenKey: telegram-support }
        ops: { tokenKey: telegram-ops }
        alerts: { tokenKey: telegram-alerts }
```

插件为每个 bot 管理自己的连接和清理。修改清单时，`configs.onUpdate()` 按 ID 比较已应用值和新值，只调整受影响的 bot。轮换 `support` 的 token 时，可写 Vault 更新 `telegram-support`，插件订阅该记录的变化并切换 `support` 的连接，`ops` 和 `alerts` 保持原连接。凭据保存和连接采用分别确认，切换失败可按 bot 查询。需要在线轮换的部署使用可写 Vault，部署绑定的值在 Host 根创建时固定。 [Vault 写入与订阅](../../docs/plugin-development/vault.md#监听凭据变动watch)

如果 Host 需要分别对 bot 执行启停、选择上游，或者其他插件要依赖具体 bot 节点，采用现有 fork 模型，给每个持久 fork 一条 YAML 声明和独立配置。每个 fork 有自己的运行代，同一定义下的 fork 共享代码和 HMR。是否保留框架级 fork，仍应根据实际 consumer 对节点身份和依赖图的要求判断。 [Plugin fork 的取舍](REMOVE_PLUGIN_FORKS.md)

## Agent 与 Workbench 如何访问

部署清单由文件提供离线可见性，在线用节点配置查询核对有效输入和采用结果。TinyBase 中的业务设置由插件提供按 ID 的列表、详情和条件更新，Workbench 与 agent 调用同一领域操作。接口说明目标、字段含义、保存结果及实际采用状态。需要读取底层数据时，在线脚本已有 `context().tinybase` 诊断入口。 [SDK 配置操作](../../docs/development/scripts.md#读取计算条件修改与核对采用) · [节点 Context](../../docs/development/scripts.md#借用已安装的服务)

仓库的 Bot Workspace 展示了按 ID 访问的方式。模拟 Telegram 来源由代码提供 bot 清单，TinyBase 按 ID 保存回复指令与模拟运行标志，Workbench 以单条记录的修订提交修改，脚本也能取得业务视图。示例的保存回执确认的是内存更新。 [模拟 Telegram 来源](../../projects/plugin-host/src/bot-lab/BotSources.ts#L10-L23) · [BotStore](../../projects/plugin-host/src/bot-lab/BotStore.ts#L16-L54) · [Bot Workspace 编辑](../../projects/plugin-host/src/bot-lab/BotWorkspacePlugin.ts#L161-L197)

## 验收场景

1. 用同一份 YAML 启动有持久文件后端的 Host。停机时能列举预设 bot 和 fork。添加 fork 时校验配置与策略后一次保存。经 Workbench 修改后可在文件中找到对应字段，重启后读取相同声明。转换现有部署时，按原优先级和 fork 继承规则对照实际生效的配置与自启行为。
2. 用三个有独立连接的 bot 验证轮换。修改其中一个的凭据，观察它采用新值，另外两个保有原连接并能继续处理消息。提交无法采用的凭据时，读到该 bot 的采用失败，仍可操作其余两个。按同样的 ID 从 Workbench 和 agent 核对保存与采用结果。
