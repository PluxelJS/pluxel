# 工程记录

这里保存仍有用的盘点、设计依据和已执行验收。记录中的版本、命令、环境和结果对应当时观察；当前机制从[工程索引](../README.md)进入。

| 记录                                                               | 保留价值                                                                      | 当前规则                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [Agent 控制材料工作流对照](agent-control-evaluation/README.md)     | 六个独立会话的任务结果、查阅量、token 与受控 HMR 回放                         | [Plugin Control](../PLUGIN_CONTROL.md)                                                           |
| [Chatbot 新架构设计](chatbot-sdk-design/README.md)                 | 平台适配器、跨平台交互、统一身份权限与管理运维设计                            | [Host](../HOST.md)、[Permissions](../../docs/plugins/permissions.md)                             |
| [Host 部署与制品验收](host-deployment.md)                          | Native/Vite、独立安装、HTTP 与平台能力的已验证范围和剩余缺口                  | [Host](../HOST.md)、[Application Build](../APPLICATION_BUILD.md)                                 |
| [Typst 原生正文与排版验收](typst-authoring.md)                     | 2026-11-20 的 PDF、旧快照重开与分章热更新采样                                 | [Typst 编辑指南](../../docs/plugins/rendering/typst-editor.md)                                   |
| [官方插件状态盘点](plugin-state-adoption.md)                       | 逐包数据语义、存储所有者、转换范围与回归入口；2026-10-31 至 11-02 的采用记录  | [TinyBase](../TINYBASE.md)、[FS](../FS.md)、[Config](../CONFIG.md)                               |
| [Worksplit 采用与验收](worksplit-adoption.md)                      | 2026-11-05 的依赖、补丁依据与三宿主验证范围                                   | [Frontend](../FRONTEND.md)、[Workbench 验收](../WORKBENCH_FLEXLAYOUT_VALIDATION.md)              |
| [时空可组合性背景](composability.md)                               | Graph、effects 和 capability 生命周期的拆分理由与外部副作用边界               | [Core 生命周期](../CORE_LIFECYCLE_SEMANTICS.md)、[能力生命周期](../PROVIDER_WITHDRAWAL_AUDIT.md) |
| [Commands 与 Permissions 解耦](commands-permissions-decoupling.md) | 静态命令、可信上下文与失败协议重构的设计依据                                  | [Commands](../COMMANDS.md)、[Permissions](../../docs/plugins/permissions.md)                     |
| [Commands 归包与 API 精炼](commands-and-permissions-refinement.md) | `@pluxel/commands/pluxel` 归包、去 Fork、`commandSpec` 子树与无 `Perm.Handle` | [Commands](../COMMANDS.md)、[Permissions](../../docs/plugins/permissions.md)                     |

记录保留可复查的结论和限制。当前 API 与源码入口在领域页更新，历史结果按其观察范围引用。
