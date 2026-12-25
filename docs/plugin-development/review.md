---
title: 插件开发检查清单
description: 在提交插件代码前，核对依赖声明、配置 Schema、资源释放与单元测试。
---

先在插件包运行 `vp exec pluxel lint` 检查声明与依赖。修复方式见[插件包指南](../development/plugin-package.md#检查与修复)。

## 1. 依赖与生命周期

- [ ] 跨插件依赖方向与拆包边界是否已对照[插件架构与依赖选型](./architecture.md#动手编码前的-5-步架构自检)核对：易变业务单向依赖或 `setup.attachTo` 稳定底座、不为 1 对 1 业务过早拆桥接包、局部平台分支统一使用 [`(import.meta.pluxel?.target ?? 'node')`](../development/plugin-package.md#构建期分支剪枝) 而未意外污染 `pluxel.targets`？
- [ ] 开放式动态扩展（如多平台适配器、通知渠道、模型 Provider）是否采用[中心注册表 + `declare module`](./model.md#中心注册表与-declare-module开放式动态扩展) 反转依赖方向，避免中心或业务插件通过直接/可选依赖与具体扩展耦合生命周期？
- [ ] 在 `init()` 阶段创建的外部资源（定时器、外部监听、Worker 任务）是否均已通过 `this.ctx.effects.defer()` 登记了清理逻辑？
- [ ] 插件在经历停止或重启后，是否能够干净退出且无悬挂的后台 Promise？

## 2. 配置与校验

- [ ] 配置 Schema 是否使用了 Valibot 的标准对象结构（`v.object(...)`），且与 `declare static readonly $spec` 同步（可运行 `vp exec pluxel lint --fix`），默认值均已在 Schema 中明确给出？
- [ ] 若支持运行时免重启配置热更新，是否已在 `init(setup: PluginInit)` 中注册了 `setup.onConfigUpdate()` 并在回调中正确更新了运行时变量？
- [ ] 插件内部是否避免了在常规配置中硬编码数据库密码或 API 密钥（应转为使用 [Vault](./vault.md)）？

## 3. 日志与错误处理

- [ ] 记录错误日志时，是否将捕获到的原始 `Error` 对象放入结构化字段中以便追溯堆栈？
- [ ] 带有高开销计算的调试日志是否使用了 `lazy()` 延迟求值？
- [ ] 对外暴露的方法在遇到可恢复的业务异常时，是否返回了清晰的错误类型或 `Result` 结构？

## 4. 自动化测试

- [ ] 是否编写了基于 `@pluxel/test` 的自动化测试，验证插件在测试宿主中的启动、方法调用与停止行为？
- [ ] 在终端运行 `vp run verify`，确认所有单元测试均能通过。
