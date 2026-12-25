# Core Lifecycle Semantics

Core 的 commit、generation 和 effects 按下述状态转换与不变量运行。源码入口见 [Core](CORE.md)，本页集中维护 transition、publication 和对应测试。

## 抽象状态词汇

| 词汇                    | 当前实现中的事实                                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| desired graph           | `PluginDefinitions` draft、runtime update draft、pending restart/start 意图共同描述下一次 `commit()` 需要达成的组成。                                                                    |
| committed graph         | `PluginDefinitions.lastGraph`，由 `definitions.build()` 验证后 `confirm()` 发布。                                                                                                        |
| node generation         | 一个 `PluginNodeSlot` 在 runtime cache 中对应的一次 `BasePlugin` instance 加 `PluginLifecycleActor`。replacement、restart、rollback cleanup 都结束旧 generation。                        |
| dependency availability | `PluginService.getRunningRuntimeInstance()` 与 graph resolution 共同决定 provider 是否可注入。required availability 影响 start scheduling；optional availability 影响 consumer restart。 |
| owner admission         | owner invocation gate 在 generation drain 开始时关闭；新 invocation 被拒绝，已接纳 invocation 收到 abort 并被等待。                                                                      |
| effect ownership        | `EffectsService` entry 从 registered/active 进入 running cleanup，随后 terminal；重复 dispose 共享 drain 结果，entry cleanup 至多被消费一次。                                            |

这些词汇用于内部测试与诊断；Plugin 作者使用[公开生命周期接口](../docs/plugin-development/lifecycle.md)。

## Transition 边界

Core commit 的当前顺序是：

```text
draft records/graph -> verify -> prepare stop/start plan -> stop old generations
                    -> confirm records/graph -> start new generations
                    -> host settlement -> prepare publication -> attach ready pairs
                    -> host publication -> publish CommitSummary
```

关键边界：

- verify/prepare 失败会丢弃全部 pending definition、node、binding 和 restart overlay，不替换 committed graph，也不停止当前 generations；
- lifecycle transition 开始即越过 point of no return；之后的 config/start/drain failure 进入 report，不把已关闭 admission 的旧 generation
  伪装成可恢复 snapshot；
- 启停和发布基于同一套[依赖计数](../packages/core/src/plugins/runtime/commit.ts)。启动和停止按就绪顺序并发执行，槽位释放后立即处理刚解锁的分支。此前批次的失败按依赖顺序报告。
- stop 按 required 和 optional 顺序先停止消费者。清理失败仍释放提供方。若异常图含环，正常队列排空后按同一并发上限清理剩余节点，每个节点只处理一次。
- start 先启动提供方。失败沿 required 依赖传播，optional 边只等待提供方得到结果。
- 按提交前后解析出的具体依赖比较。默认提供方切换仅影响实际改绑的消费者，固定 override 和提供方本身保留。监听默认 token 仍会收到新实例。
- `optional` 观察具体定义的默认节点。缺席后重试仍失败时保留消费者。出现、消失或替换时沿正在运行的依赖链换代。新增提供方先启动，等可选消费者确定是否换代后再启动其下游。同一消费者可同时通过必需依赖选择一个 fork。
- `attachTo` 按具体默认提供方和声明方的 generation 建立独立接入。任一端退出时先通知取消，排空在途调用，允许清理访问旧提供方，最后撤销视图、调用接收者及缓存方法。并发停止共享清理。排空超时时，同一消费节点与目标定义之间的新接入报告冲突，避免重复注册。
- 接入视图仍不可扩展，属性通过固定访问器投影。原型链增加一个可撤销的链接，使用期间保留 `instanceof` 和 `constructor`。撤销会断开框架持有的实例、上下文和方法引用。业务自行保存的返回对象或上下文由业务管理。普通构造依赖继续使用原有视图。
- 接入失败按 `attachment_setup_failed` 或 `attachment_cleanup_failed` 记录在消费方，附目标、Part 路径与源码偏移。部分成功的 setup 会回滚，同一对实例只尝试一次。此类问题保留两端的 running 状态；
- generation stop 先关闭 owner admission，再 abort generation，再 drain effects；
- construction/finalize/config injection/init 失败会淘汰该 generation 的 runtime cache；rollback cleanup 失败不会覆盖 primary cause，
  而是作为独立 `drain_failed` fact 进入同一 report；
- root 创建前固定的 package-private generation finalizer 在 Part 与 Plugin init 成功后、running transition 前执行；finalizer throw 仍是
  `start_failed`，并进入同一 rollback/drain 边界。init 已因 abort/timeout 失效时不再调用 finalizer；
- 独立 generation finalizer 可以并发，跨 generation validation 不在 completion-order-sensitive finalizer 中 first-wins。Core 在 start wave
  结束后以 provider-first、同 frontier canonical node address 顺序调用 async host settlement；settlement rejection 作为对应 generation
  `start_failed`，required closure 被 drain/block，optional ordering closure 重启，新 generation 继续在同一 operation 内 settlement；
- 同一 operation 的全部 start outcome 确定后，package-private async host preparation 先消费最终 frozen publication fact，再由同步
  publication callback 消费同一 object identity。两者都位于 `_lastCommit`、instance watcher、commit listener 与返回值可见前；
  publication 只允许 no-fail/no-return pointer exchange。任一 callback 违反契约会原样拒绝 commit、阻止 summary publication并把 root
  标记为不可继续提交，不回滚已经确认的 graph；
- reachable PluginPart 的 required provider 在 owner graph 上统一调度；Part constructor/init/cleanup 失败结束整个 owner generation，
  report 保留 definition-local `partPath`，但不产生 Part lifecycle 状态；
- Part occurrence attribution 由 Core internal state 与 effects metadata 持有；Context 不公开 attribution 或等价 identity accessor；
- `init(setup: PluginInit)` 为每个 Plugin 和每个 `PluginPart` 各自打开独立的一次性 `initActive` 窗口（`isPluginInitializing(owner)`），窗口内才允许调用 `setup.optional` / `setup.attachTo` / `setup.onConfigUpdate` / `setup.configControl` 以及 `Commands.register` / `Perm.register` / `PermissionEngine.provide` / `Workbench.publish`；`setup.signal` 联动 `startTimeoutMs` 与整代寿命信号 `ctx.signal`；
- `init()` abort 或 timeout 后的 late fulfillment 不会发布 running generation；late cleanup（函数或 TC39 `Disposable` / `AsyncDisposable` / `{ dispose() }`）会立即进入同一 drain/report 边界；
- 内部 `beginUpdate()` 返回的草稿与 `prepare()` 句柄共享一次提交机会。任一入口开始提交或回滚后，另一入口不能再次提交。回滚清除本次显式重启请求，保留已发布图上尚未启动的节点供后续重试。
- `commit()` 成功时，`result.val` 是本次发布给监听者的同一份不可变 `CommitSummary`，包括没有启停的提交。宿主基于这份回执处理启动、关闭与错误。失败时只消费本次错误。
- `lastCommit` 供当前状态查询。晚到的生命周期问题通过订阅发布新的摘要，原回执保持不变；若后续提交已经发布，晚到的摘要不会覆盖它。

## 不变量矩阵

测试路径相对 `packages/core/tests/`。

| ID  | 不变量                                                                                                                      | 当前测试证据                                                                                                 | 边界                                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| L1  | running consumer 的每个 required dependency 都解析到 running provider generation。                                          | `plugins/PluginRecovery.test.ts`                                                                             | 只覆盖 lowered graph dependency；任意 runtime lookup 不会被提升为 required edge。                    |
| L2  | 同一 Plugin node 在稳定点最多有一个可对外使用的 generation。                                                                | `plugins/PluginService.inflight-update.test.ts`, `plugins/CoreTestHost.test.ts`                              | 稳定点指 awaited commit 后；不声明 rolling update 零停机。                                           |
| L3  | generation 离开 running 后不再接受新的 owner invocation。                                                                   | `plugins/OwnerInvocations.test.ts`                                                                           | 只覆盖通过 owner invocation gate 接纳的调用。                                                        |
| L4  | consumer cleanup 完成前，其 graph provider 不进入最终 drain。                                                               | `plugins/PluginService.teardown.test.ts`, `plugins/PluginIntegration.test.ts`                                | graph ordering 不能证明隐藏外部 effect 可交换。                                                      |
| L5  | 已失效的 `init()` settlement 不得重新发布 generation。                                                                      | `plugins/PluginService.late-init.test.ts`, `plugins/PluginService.inflight-update.test.ts`                   | late returned cleanup 会被执行并进入 report；无法接管脱离 signal/effects 的后台任务。                |
| L6  | 每个 effects cleanup entry 至多执行一次。                                                                                   | `EffectsService.test.ts`, `EffectsService.scope.test.ts`                                                     | cleanup 是否真是原操作的逆由领域代码负责。                                                           |
| L7  | drain 中 reentrant 登记的 cleanup 也在该 drain 边界内到达 terminal。                                                        | `EffectsService.test.ts`, `EffectsService.scope.test.ts`                                                     | 仅限通过同一 effects scope 注册的 entry。                                                            |
| L8  | required provider failure 只阻塞 dependent closure，不破坏无关 running branch。                                             | `plugins/PluginRecovery.test.ts`                                                                             | 宿主进程级故障和外部系统故障不在 Core graph failure propagation 内。                                 |
| L9  | optional absent -> absent 不产生 consumer restart；真实 availability transition 对同一 consumer 每个 plan 最多重启一次。    | `plugins/PluginIntegration.test.ts`                                                                          | `optional` 在 `init()` 顶层同步取值。                                                                |
| L10 | 系统静止后，running projection 与最新成功验证的 desired graph 及 lifecycle failure facts 一致。                             | `plugins/PluginRecovery.test.ts`                                                                             | 这是 bounded convergence 断言；timeout、外部 emission 和显式宿主 retry policy 仍可能让历史影响结果。 |
| L11 | generation admission 的 primary failure 与 rollback drain failure 是独立事实；失败 instance 不留在 runtime cache。          | `plugins/PluginRecovery.test.ts`, `plugins/PluginService.late-init.test.ts`                                  | late settlement 在初次 summary 发布后通过 immutable successor 增补，不回写历史对象。                 |
| L12 | PluginPart dependency、construction、init 与 cleanup 共享 owning Plugin 的 graph/generation 边界。                          | `plugins/PluginAssembly.test.ts`, `plugins/PluginPartLifecycle.test.ts`, `plugins/PluginLoweringAbi.test.ts` | `partPath` 只用于 config/diagnostic attribution，不是可治理 identity。                               |
| L13 | host finalizer 位于 author init 与 running 之间；commit publication 位于全部 start outcome 与任何稳定 summary reader 之间。 | `plugins/PluginService.host-lifecycle.test.ts`                                                               | 两者只通过 pre-root package-private authority安装；publication callback 不允许异步工作或用户代码。   |
| L14 | 仅有 `attachTo` 时，目标变化不重建声明方及其必需下游。每次挂载分别接入和清理。                                              | `plugins/PluginAttachments.test.ts`                                                                          | 同时声明 `optional` 会保留其重启范围。                                                               |

## 回归场景

每个生命周期用例围绕一次会改变运行结果的操作。在操作结算后核对当前 instance、回执或已释放的资源。用可控的异步屏障验证仍在进行的 init、invocation 和清理，并在操作完成后检查下一代是否可用。边界选择见[测试设施](TESTING.md#回归取舍与验证所有权)。
