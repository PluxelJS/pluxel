# 插件目标平台声明

同一份已编译插件可以交给 Node、嵌入式引擎和 Cloudflare 的 Host 运行，整个依赖树都须能在目标引擎执行。[跨平台宿主契约](../../docs/host/runtime-portability.md#开发与交付) 当前发行包没有可读的目标信息：`pluxel.nodeArtifacts` 只开启 Node 制品清单，插件是否面向特定 Host 要到应用构建报错、import 失败或运行行为异常时才知道。

官方插件中，Package Manager 经 `@pluxel/host/sources` 读取本地包目录，并用 `@pnpm/napi` 安装。Redis 依赖长连接 TCP 客户端。Storage 的本地后端直接写文件。Auth、Cache 和 Rates 只用 `node:crypto` 计算 hash、随机数与 HMAC，Web 标准 API 可以覆盖这些用途。

## 为什么以声明为准，而非由运行能力推断

import 只说明模块能否加载，不说明插件的运行前提是否成立。Cloudflare 开启 `nodejs_compat` 后可以导入 `node:fs`，文件却只存在于临时目录；长连接 TCP 客户端能否维持取决于 isolate 寿命；进程常驻的内存状态和后台定时器也不会体现在 import 中。同时，外部运行时的 Node 兼容性会持续演进，为各平台维护探针和兼容矩阵成本过高。

因此由 `package.json` 中的 `pluxel.targets` 作为唯一权威声明：作者明确知道运行前提时自行声明，构建工具在未声明且检测到高确定性平台特征时保守补写并警告，既避免遗漏，也不与作者意图对抗。

## 契约：默认跨平台，特定目标由 `pluxel.targets` 声明

插件包在 `package.json` 中可选填写包级的 `pluxel.targets`，取值为 Pluxel 的 Host 入口：

| 值           | 对应 Host 入口                                                 |
| ------------ | -------------------------------------------------------------- |
| `node`       | `@pluxel/host`，含 Electron 主进程                             |
| `embedded`   | `@pluxel/host/embedded`，含浏览器 Worker、LLRT 与 React Native |
| `cloudflare` | `@pluxel/host/cloudflare`                                      |

未填写表示可移植，插件须遵守以下约定：

- 只使用 ECMAScript、[移植表](../../docs/host/runtime-portability.md#移植到新的-js-引擎)列出的 Web 与引擎基线，以及 Pluxel 公开 API。
- 有持久性或寿命前提的资源经 Pluxel API 申请并写明要求，如 `ctx.fs({ durable: true, writable: true })`、`ctx.tinybase.open({ durable: true })`、Vault 和 `ctx.fetch`。目标 Host 无法满足时返回 `ENOTSUP`、`DURABILITY_UNAVAILABLE` 等可观测错误。[文件系统](../../docs/plugin-development/fs.md) · [TinyBase](../../docs/plugin-development/tinybase.md)
- 不依赖进程常驻的内存状态，也不在 Host 生命周期之外运行后台定时器。

依赖平台模块、原生模块或上述约定之外运行前提的插件，声明它实际支持的入口（如 `["node"]`）。`package.json` 本身随 tarball 发布，市场、安装器与应用构建均已读取该文件，无需新增控制清单或摘要文件。

## 构建时保守补写与静态检查

包构建成功后已由 `runRules` 回写 `pluxel.artifactRoot`、控制导出和插件依赖，并逐条输出修改说明。[构建回写](../../packages/rolldown/src/cli/plugin-metadata.ts) · [规则集](../../packages/rolldown/src/cli/rules/index.ts) 目标声明作为同一组规则中的一项，检测数据由本次构建的 Rolldown 插件在输出阶段收集。

### 克制的高确定性检测规则

由于构建会自动补写字段，规则以低误报为先，初期只收录模块级的高确定性信号，不扫描易误报的全局变量（如跨平台库常用的 `process.env.NODE_ENV`、`typeof Buffer`）：

| 检测到                                                                                                                       | 保守推断         |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `node:*` 与裸 Node builtin                                                                                                   | `["node"]`       |
| 原生模块（复用 [Node 制品](../../packages/rolldown/src/plugin-artifact/node-module.ts)的 `.node` / `napi` / `gypfile` 证据） | `["node"]`       |
| 平台专属框架子路径（如 `@pluxel/host/sources`）                                                                              | `["node"]`       |
| `cloudflare:*`                                                                                                               | `["cloudflare"]` |

检测扫描最终输出 chunk 的模块导入，并对保留为外部的依赖按需做浅层/闭包检查，命中首个确定信号即停止以控制构建开销。`defineNodeModule` 与 `defineWorkerTask` 制品本身以 Node 为目标，由执行它们的宿主服务承担，不参与包级入口推断。[Node 制品](../ARTIFACT_BUILD.md#node-declarations-与-native-owner)

推断取保守值：例如 Cloudflare 开启 `nodejs_compat` 后可用的 `node:crypto` 仍推断为 `["node"]`，作者在真实环境验证后可自行改为 `["node", "cloudflare"]`。

### 写入与所有权规则

| 包的状态                         | `pluxel build` / `pluxel lint --fix` 行为                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 未声明，无命中                   | 不写入，保持默认可移植                                                                                              |
| 未声明，有命中                   | 自动写入推断值并输出警告，附引用路径（入口 → 模块 → specifier），提示作者审阅 diff 或改用可移植实现后删除该字段     |
| 未声明，多条命中推断出的交集为空 | 不写入并输出警告，交由作者显式决定                                                                                  |
| 已声明                           | **绝不覆盖、不收窄、不删除。** 仅在取值非法时报错；所列入口与检测结果明显矛盾，或只含 `node` 却无任何命中时给出提示 |

字段一经写入即归作者所有，工具后续不再擅自修改。`pluxel lint`（用于只读检查与 CI）执行同一套检测，只报告缺漏或冲突而不改写文件。

## 读取方

1. **应用构建。** 应用明确知道自身使用的 Host 入口，打包前核对每个插件包的 `pluxel.targets`；未声明视为可移植，已声明但不含当前入口时直接报错，附包名、声明值与目标入口。
2. **Package Manager 安装预检。** 托管安装运行在 Node Host，候选包声明了 `pluxel.targets` 且不含 `node` 时拒绝安装。[Package Manager](../../docs/plugins/package-manager.md)
3. **市场。** 直接展示 `pluxel.targets`（未声明显示为“跨平台”）。官方插件在[三端示例](../../projects/host-targets/README.md#构建与验收)的对应 Host 中通过冒烟验收后，额外标注已验证的入口与日期。

Host 启动不读取 `pluxel.targets`，保持零启动开销；宿主服务的依赖缺口仍由 `dependencies.json` 与 Host 的接纳结果报告。

## 官方插件的处理

| 插件            | 处理                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| Auth            | hash、随机数与 HMAC 改用 WebCrypto；密码哈希的 `scrypt` 无对应 WebCrypto 算法，改用纯 JS 实现前量测登录延迟。   |
| Cache、Rates    | `createHash` 改用 WebCrypto 或纯 JS 实现。`crypto.subtle.digest` 为异步，同步调用点随之调整。                   |
| Redis           | 构建经 `redis` 依赖命中 Node builtin，自动补写为 `["node"]`。                                                   |
| Package Manager | 构建经 `@pluxel/host/sources` 与 `@pnpm/napi` 命中，自动补写为 `["node"]`。                                     |
| Storage         | 当前先按包级声明为 `["node"]`；若需在非 Node 平台使用 S3 后端，后续拆出独立 S3 插件包，不提前引入子路径级声明。 |

## 实施顺序

1. 清理 Auth、Cache 和 Rates 中可由 Web 标准替代的偶然 Node 耦合。
2. 在 `@pluxel/rolldown` 实现检测插件与 `runRules` 目标规则，同步接入 `pluxel lint` / `--fix`，用 Redis、Package Manager 和 Storage 核对补写结果与警告路径。
3. 接入应用构建检查与 Package Manager 安装预检，同步插件包文档与模板。
4. 市场读取并展示 `pluxel.targets`，官方插件在三端示例中取得已验证入口标记。

## 待判断的问题

- **外部依赖的遍历深度与解析条件。** 只检查包自身 chunk 与直接外部依赖，还是按非 Node 条件递归检查外部闭包？需在构建耗时与漏报率之间找平衡。
- **是否需要按导出子路径声明。** 目前只有 Storage 同时包含 Node 本地后端与可移植 S3 后端，先保持包级声明，等出现更多同类场景再评估拆包与子路径声明的取舍。
- **`embedded` 的细分时机。** 浏览器 Worker、LLRT 与 React Native 能力存在差异，等出现只支持其中部分引擎的真实插件后再决定是否细分。

## 验收

- Auth 迁移前构建自动写入 `pluxel.targets: ["node"]` 并警告指向 `node:crypto`；迁移后删除该字段重新构建不再写入，并在三端示例的 Chromium Worker 与 workerd 中通过验收。
- 作者手写 `["node", "cloudflare"]` 后，重复构建保持原值不变（两次构建 `package.json` 字节一致），仅在检测到 `node:*` 时输出提示。
- `pluxel lint` 在未声明但命中 `node:*` 时报告问题且不修改文件，`pluxel lint --fix` 写入与构建一致的推断值。
- Redis 声明 `["node"]` 后，Cloudflare 应用构建引用它时在打包前报错，包含包名、声明入口与应用入口。
- Package Manager 预检拒绝 `pluxel.targets: ["cloudflare"]` 的候选包，接纳未声明的包。
- 可移植插件申请 `ctx.fs({ durable: true, writable: true })`，在 Cloudflare Host 返回 `ENOTSUP`，在挂载持久后端的 Node Host 可读回重启前写入的内容。
