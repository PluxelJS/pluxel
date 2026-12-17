# Plugin 作者面与引用契约重构提案

本目录汇总面向下一轮 breaking release 的 Plugin 契约整体重构设计，按「插件内部」与「插件外部」拆为两份正交子提案，计划在同一次 ABI 与公开导出升级中一并落地：

| 层面                       | 负责范围                                                                                                                                                                                                                                                                          | 设计入口                                    | 当前状态               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------- |
| **插件内部作者面**         | `@Plugin({ provides, ... })` 单对象装饰器、`constructor`（纯依赖）+ `this.use`（`config`/`part`）+ `init(init)` 收口、`static readonly configSchema` / `configParts`、`workbench.define(PluginRef)`、`definePluginRef` 类型约束、`pluginMethodDecorator` 合规化、`ctx.events.bus` | [作者面与声明契约](authoring-surface.md)    | 主方案与关键细节已收敛 |
| **插件外部引用与地址契约** | 默认传 Plugin / 控制描述符本体、`static readonly forkable = true`、全系同构的 `.definitionAddress()` / `.nodeAddress()` / `.fork(id)`、纯地址与执行证据分离、零加载边界与 Vite HMR 剥离                                                                                           | [目标引用与地址契约](target-and-address.md) | 主方案与关键细节已收敛 |

相关现行架构与规则见 [Plugin 系统](../../PLUGIN_SYSTEM.md)、[Plugin Identity](../../PLUGIN_IDENTITY.md)、[Plugin 控制](../../PLUGIN_CONTROL.md)、[Core](../../CORE.md)、[Config](../../CONFIG.md) 与 [Testing](../../TESTING.md)。是否保留 fork 的前置背景见 [Plugin fork 的取舍](../REMOVE_PLUGIN_FORKS.md)（本组提案以**保留 fork** 为前提）。

---

## 两份提案的交汇与协同

将两项重构统筹在同一轮发布，而非分批破坏升级，有 4 处直接协同：

1. **一次性升级 Lowering ABI 与 Control Manifest**：内部作者面的 `@Plugin({ provides })` / `this.use` / `init(init)` / 配置契约改动与外部引用的 `forkable?: true` lowering、`PluginControlDescriptorData`（format 3 / manifest format 5）共同修改 `@pluxel/core/toolchain` 与 `@pluxel/rolldown`，合并发布可避免连续两轮全仓重建与控制快照失效。
2. **`BasePlugin` 与 `@Plugin` 内外面同步收口**：装饰器合并为单对象参数 `@Plugin({ provides, displayName, startTimeoutMs })`；实例面将 `this.plugins / parts / configs` 收口到 `this.use`（`config` / `part`）+ `init(init)`，保留 `constructor` 纯必需依赖与 `this.config.xxx` 直读；静态面统一为纯数据投影 `.definitionAddress()` / 无参 `.nodeAddress()`、编译期受控 `.fork(forkId)` 及 `static readonly` 类契约。
3. **`PluginRef` 成为全系同构的零加载锚点**：保持 `definePluginRef<T extends BasePlugin>()` 与 `defineServiceRef<T>()` 分立；内部侧承担 `optional`、`attachTo`、Commands、Permissions 与 Workbench 静态归属；外部侧提供与类/描述符同构的 `.definitionAddress()` / `.nodeAddress()` / `.fork(forkId)` 纯地址投影，服务跨包零值导入装配。
4. **全仓测试与文档一次迁移**：测试文件在升级 `host.start(CounterPlugin)` 的同时同步迁移新的作者面语法与模板，避免两次大规模测试/文档改写。

---

## 联合评审进度

- **已收敛决策**：
  - `@Plugin(...)` 改为单对象参数 `@Plugin({ provides?, displayName?, startTimeoutMs? })`，消除位置重载并在编译期约束必须继承 `BasePlugin` 或指定的 `provides` 抽象令牌；
  - `BasePlugin` / `PluginPart` 内部收口为四层正交边界：`constructor`（纯必需依赖）、`this.use`（`config` 保留直读 / `part`）、`init(init: PluginInit)`（`signal` / `optional` / `attachTo` / `onConfigUpdate` / `configControl`）、`this.ctx`（运行期能力；`ctx.events.bus` 分离全局广播，保留 `ctx.fetch` / `ctx.wretch` / `ctx.fs()` 不变）；
  - 保持 `definePluginRef<T extends BasePlugin>()` 与 `defineServiceRef` 分立并补齐类型约束；`workbench.define(PluginRef, ...)` 对齐 Commands / Permissions 归属；`pluginMethodDecorator` 改为走节点 committed binding 与 generation 状态槽；
  - 配置静态契约统一采用 `static readonly configSchema`（及有配置 Part 时的 `static readonly configParts`），严格默认未声明即无配置，彻底移除 `CONFIG_SCHEMA`、`CompositeConfigSchema` 与 `: never`，与 `static readonly forkable = true` 保持同一类级静态声明范式；
  - 保留 fork，采用 `static readonly forkable = true` 替代 `@Plugin({ forkable: true })`，兼容抽象令牌单继承；
  - 全系引用对象（Plugin 类、fork 目标、`/control` 描述符、`PluginRef`）统一方法命名：`.definitionAddress()`、无参 `.nodeAddress()` 与 `.fork(forkId)`，纯地址彻底剥离 `[evidenceMarker]`，零闭包/零热路径开销；
  - 多态消费端（如 `PermissionsPlugin` 查询过滤）使用 `@pluxel/core` 导出的 `resolvePluginDefinitionAddress` / `resolvePluginNodeAddress`。
- **实施前留待细化的边界**：
  - 见 [authoring-surface.md §6.2](authoring-surface.md#62-后续进入实现前可继续细化的探索点)（Workbench 多插件复用规格辅助函数，以及测试内联插件与 `static readonly configSchema` 的 ergonomics）。
