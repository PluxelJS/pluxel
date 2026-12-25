# 为什么保留 Plugin 类与构造函数注入

2026-12-22，主仓 `5755f5326de9`，官方插件 `c88fbebda91b`。现行契约见 [Plugin 作者模型](../PLUGIN_SYSTEM.md#plugin-作者模型)。

**决策**　具体插件用 `@Plugin()` 标记的类声明，必需依赖通过构造函数注入。即使允许一次性迁移所有调用方，也不增加对象式 `definePlugin({ inject, init })`、逐字段 `this.$use.inject(Token)` 或批量 `this.$use.inject({ ... })`。配置直接读实例字段，宿主所需的 `$spec` 交给工具从字段声明同步。

## 只实现 init 也需要插件身份

注册路由、订阅事件和发布页面的插件可以只写 `init()`。没有公开业务方法，仍可能有下游依赖。例如 [PluginContributionFontManager](../../projects/plugin-host/src/demo/PluginContributionFontDemo.ts) 只发布 Workbench 页面，消费方通过构造函数取得它，将实例作为页面关联的提供方。按公开方法数量划分插件种类会漏掉这样的调用关系。

原型将对象声明转换为 `BasePlugin` 子类，验证了抽象依赖、调用方归属、配置更新和重启清理。这条路径仍要构造实例、建立 Context、管理依赖图和释放资源。原型未做运行时性能基准测试。

支持第二种声明还要适配静态引用、源码检查和[控制接口生成](../../packages/rolldown/src/control/generate.ts)。对象工厂可从配置 schema 推导类型，但在 TypeScript 7.0.2 开启 `isolatedDeclarations` 时，直接导出 `const P = definePlugin(...)` 仍需显式类型标注（TS9010）。

让对象工厂也返回业务 API 会遇到两个额外问题。`init()` 返回值已有清理语义，带 `dispose()` 的业务对象会产生歧义。[Otel](../../plugins/otel/src/index.ts) 和 [Playwright](../../plugins/browser/playwright/src/index.ts) 的抽象类还实现了启动、调用方隔离和清理，单独的类型令牌无法复用这些实现。

## 为什么必需依赖集中在构造函数

[ReportStudioPlugin](../../projects/plugin-host/src/showcase/ReportStudio.ts) 的 `this.cacheProvider.scope(...)` 可直接追到参数属性 `private readonly cacheProvider: Cache`。一处声明给出名称、类型、可见性和只读约束，构造函数列出整组必需依赖。实际选中的实现由宿主绑定决定。

逐字段注入会为每个依赖重复相同的操作。批量注入能消除这种重复，`this.deps.cacheProvider` 在使用处也直接表明来源，代价是每次访问多一层路径或需要局部解构。构造函数用参数属性集中列出借用的提供方，各成员可以独立指定可见性。`$use.config()` 和 `$use.part()` 分别声明插件自己的配置和子部件。同步和异步启动都放在 [init()](../../docs/plugin-development/lifecycle.md#生命周期各阶段)。

开发者和 Agent 都可以按成员名定位参数属性，通过 TypeScript 跳到能力声明。尚未比较不同写法下 Agent 的任务成功率或 token 消耗。

## 源码对照

在 `projects/`、`plugins/`、`packages/create/template/plugins/` 和 `packages/services/` 的业务与示例源码中扫描到 69 个 `@Plugin` 类。以下对照样本有重叠。使用仓库格式化规则，统计行数时排除导入、注释和空行。

- **对象声明**　选取 17 个除构造函数外只有 `init()` 的类，加上带配置的 [PageFragment](../../projects/host-wxt/src/fragment.ts) 和 [TrackingParameters](../../projects/host-wxt/src/tracking.ts)。保留业务逻辑，两边使用相同的假设配置接口。19 个类共 261 行，改写为对象共 240 行。8 个样本行数相同，节省行数的中位数为 1。样本含重复的权限演示，不能据此推算整个插件生态的收益。
- **字段注入**　23 个显式构造函数都只声明参数属性并调用 `super()`。换成逐字段注入后，声明从 86 行减至 34 行，非空白字符从 1705 增至 1797。20 个单依赖类各少 4 个字符，2 个双依赖类各多 12 个字符，10 个依赖的 ReportStudioPlugin 多 148 个字符。
- **批量注入**　将 22 个仅含私有依赖的构造函数改写为 `private readonly deps = this.$use.inject({ ... })`，保留名称，直接将 `this.x` 改成 `this.deps.x`。声明从 83 行减至 33 行，少 101 个非空白字符。70 处访问各多 5 个字符，连同格式化变化，类体合计多 251 个非空白字符。依赖最多的 ReportStudioPlugin 在 24 处访问后仍净省 12 个字符。排除公开 `typst` 成员的 [ReportRenderPlugin](../../projects/typst-agent-workspace/src/index.ts)，因为改成私有依赖集合会改变公开接口。

## 单配置能省掉什么

同一范围的 34 个自有配置字段中，24 个为私有字段。类内有 160 处直接访问配置成员，10 处把配置字段传给 `onConfigUpdate`，没有把字段传给 `configControl` 的调用。引入 `this.config.current` 会让最常见的读取多一层，给配置对象加 `onUpdate` 等方法还会与同名业务字段冲突。

每个 Plugin 或 Part 只有一份自有配置，运行时可以从当前实例找到它。但 [PluginInit](../../packages/core/src/plugins/composition/PluginInit.ts) 本身不携带 Schema 类型。`setup.onConfigUpdate(this.config, listener)` 从参数推导转换后的值，`setup.configControl(this.config)` 还需要转换前的写入类型。框架同时[核对字段归属](../../packages/core/src/plugins/composition/ConfigUpdate.ts)。让作者在 `init` 参数上显式标注所属插件类型，只会把重复移到方法签名中。

### 为什么保留 `$spec`

宿主要在实例创建前推导配置输入。用 TypeScript 7.0.2 生成声明文件，私有配置字段只留下 `private readonly config`，改成 `protected` 后通用宿主类型也不能直接索引该字段。把 Schema 传给泛型基类的类型原型通过了源码和声明文件消费测试，但抽象提供方也要传递泛型，运行时还需要从被擦除的类型恢复 Schema 引用。原型只验证了类型，未实现这一编译步骤。

在 28 个包含配置字段的源码文件中，从内存副本删除 35 个 `$spec`（含一个只挂载带配置 Part 的类），再运行[单文件修复器](../../packages/rolldown/src/lint/fixer.ts)。33 个逐字恢复，另外两个仅有排版差异。再次运行均无变化。样本中所有自有配置都引用命名 Schema。跨文件挂载还需[包级检查](../../docs/development/plugin-package.md#检查与修复)。

### 为什么要求引用同一份 Schema

在上述版本的临时用例中，字段使用 `v.object({ port: v.number() })`，手写的 `$spec` 却将输入和输出都标成 `{ port: string }`。当时的单文件同步规则没有报告错配，宿主传入 `'abc'` 通过了 TypeScript 检查，测试宿主在启动校验时拒绝。把同一显式类型标在 Schema 常量上，TypeScript 在赋值处报错。使用 `typeof` 引用常量的正向用例覆盖了默认值、字符串转数字、两层 Part、fork 隔离和监听失败后保留旧运行值。

因此把自动修复限定在可以从字段确定的引用上。移动内联工厂调用可能改变求值时机，整段替换混有手写类型的声明也会丢失作者意图。这两类情况都留给作者核对。现行边界见[配置类型与路径](../CONFIG.md#typescript-声明与路径)，回归用例覆盖[单文件诊断](../../packages/rolldown/tests/lint-rules.test.ts)和[跨文件写回](../../packages/cli/tests/lint.test.ts)。

## 什么情况值得重开讨论

新方案应指出现有模型难以表达的实际任务，或提供可复查的收益。例如能删除哪些编译规则、在同等生命周期保证下减少多少启动开销，或让开发者和 Agent 更可靠地定位依赖与修改配置。仅凭 `init()` 插件数量、单依赖示例行数或与 `$use` 写法对称，无法说明增加入口的价值。

复核时同时覆盖简单注册、多依赖、只发布页面却被注入的插件，以及复用抽象类实现的提供方。核对静态身份、宿主覆盖、并发调用方归属和重启后旧引用撤回，避免把删掉能力计作简化收益。
