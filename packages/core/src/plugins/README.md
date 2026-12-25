# 插件系统（core/plugins）

这套目录承载 Plugin identity、definition facts、DI graph、generation lifecycle 与作者 composition facade。权威设计见：

- [`../../../../engineering/CORE.md`](../../../../engineering/CORE.md)
- [`../../../../engineering/PLUGIN_SYSTEM.md`](../../../../engineering/PLUGIN_SYSTEM.md)
- [`../../../../engineering/CONFIG.md`](../../../../engineering/CONFIG.md)

## 当前实现基线

- `PluginDefinitionSlot` 唯一识别 canonical entry + root named export；`PluginNodeSlot` 再区分 default/fork node。
- route/storage boundary 使用结构化 entry/definition/node address；Core intern 后只按 slot object 查图。
- `@Plugin` 是薄 marker，只携带 `displayName`、`category`、`startTimeoutMs` 和显式 `provides` 抽象令牌关系；`forkable` 由 `static readonly forkable = true` 单一声明，配置/Part 类型投影由纯类型 `declare static readonly $spec` 表达。
- constructor required dependency 和 `definePluginRef<T>()` optional dependency 都来自 toolchain lowering facts。
- `init.optional(Ref)` 读取本代输入，`init.attachTo(Ref, setup)` 登记每对运行实例独立回收的资源。两种声明均位于 `init(init: PluginInit)` 顶层。
- `init.onConfigUpdate(this.config, listener)` 绑定声明者 Context 与 generation；配置保存只通知，不隐式 restart。
- `init()` cleanup 与显式 effects 是唯一 generation teardown；没有并行 lifecycle cleanup hook。
- Plugin/PluginPart class 各自最多声明一个 `this.$use.config(ObjectSchema)` class field；runtime 仍只有一个 owner record。
- `this.$use.part(PartClass)` lower 静态 containment；Part 自动得到 child Context/effects/config，并先于 owner 启动。

class name、constructor object、`displayName` 和 `category` 都不参与 graph identity。没有 lowering facts 的 Plugin 必须明确失败，不允许
reflection 或 name fallback。

## 目录结构

### runtime/

- `identity.ts`：address validation、slot interning 与 formatting；
- `definition.ts`：lowered definition/config/ref facts；
- `PluginService.ts`：registry、graph commit、slot-aware read 与 internal subscriptions；
- `PluginActor.ts`：generation state machine、late init settle；
- `plugin-service/LifecycleManager.ts`：start plan 与 timeout；
- `plugin-service/*`：commit planning、dependent closure、lifecycle report 与 transaction；fork 只是结构化 node variant，
  不存在独立 constructor/runtime layer。

### decorators/

- `PluginDecorator.ts`：作者选项校验与 `@Plugin`；
- `marker.ts`：求值期 marker 的登记与一次性消费，避免 marker 存储反向依赖 generation runtime；
- decorator 不能恢复 arbitrary metadata bag 或 name identity。

### composition/

- `BasePlugin.ts`：Context、`this.$use`、init cleanup adoption 与 generation drain；
- `PluginInit.ts`：Plugin 与 Part 的单次 `init(init: PluginInit)` 窗口（`signal`、`optional`、`attachTo`、`onConfigUpdate`、`configControl`）；
- `ConfigUpdate.ts`：generation field binding、listener registration、children-before-owner notification 与确认；
- `PluginPart.ts`：owner-bound Part authoring、containment construction 与 lifecycle；
- `symbols.ts`：内部 Context/generation symbols。

简单拆分使用普通 class/function；需要局部 config/scope/capability owner、但不独立治理时使用 `PluginPart`。需要独立失败状态、
启停、replacement、config owner 或治理边界时建模为 Plugin。

## 验证入口

- 黑盒测试集中在 `packages/core/tests/`；
- identity/optional graph 测试覆盖同名 Plugin、required/optional cycle、restart closure 与 provider generation transition；
- lifecycle 测试覆盖 invocation gate、effects drain、rollback、replacement 和 late init cleanup；
- raw runner 只验证缺少 lowering facts时 fail-fast，不能作为正常 Plugin 作者路径。
