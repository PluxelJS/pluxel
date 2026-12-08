# 插件目标平台声明

同一份已编译插件可以交给 Node、嵌入式引擎和 Cloudflare 的 Host 运行，前提是其主模块运行时依赖闭包能在目标引擎加载并满足运行模型。[跨平台宿主契约](../../docs/host/runtime-portability.md#开发与交付) 当前发行包缺乏可读的目标平台契约：`pluxel.nodeArtifacts` 只标记 Node 独立制品清单的存在，插件是否绑定特定 Host 要到应用打包报错、import 失败或运行期行为异常时才能暴露。

官方插件中，Package Manager 经 `@pluxel/host/sources` 读取本地包目录并用 `@pnpm/napi` 安装；Redis 依赖长连接 TCP 客户端；Storage 的本地后端直接写文件；Auth、Cache 和 Rates 只用 `node:crypto` 计算 hash、随机数与 HMAC，可由 Web 标准 API 覆盖。

## 为什么以声明为准，而非由运行能力推断

模块导入只能说明模块能否加载，不能说明运行前提是否成立：Cloudflare 开启 `nodejs_compat` 后可以导入 `node:fs`，文件却仅存在于临时内存；长连接 TCP 客户端能否维持取决于 isolate 寿命；进程常驻的内存状态和宿主生命周期之外的后台定时器也不会体现在 import 中。同时，外部运行时的 Node 兼容层持续演进，为各平台维护探针和兼容矩阵既昂贵又脆弱。

因此以 `package.json` 中的 `pluxel.targets` 作为唯一权威声明：作者明确拥有声明权，工具链基于高确定性静态信号做**只读校验**，并由显式 `pluxel lint --fix` 生成可审查的声明变更。

## 契约：默认跨平台，特定目标由 `pluxel.targets` 声明

### 目标集合与兼容判定代数

插件包可在 `package.json` 中可选填写包级的 `pluxel.targets`，合法元素为 Pluxel 的 Host 入口标识：

| 值           | 对应 Host 入口                                                 |
| ------------ | -------------------------------------------------------------- |
| `node`       | `@pluxel/host`，含 Electron 主进程                             |
| `embedded`   | `@pluxel/host/embedded`，含浏览器 Worker、LLRT 与 React Native |
| `cloudflare` | `@pluxel/host/cloudflare`                                      |

所有消费方（应用构建、Package Manager 预检、市场）共享同一条兼容判定规则：

```ts
type HostTarget = 'node' | 'embedded' | 'cloudflare'

function isCompatibleWithTarget(
	targets: readonly HostTarget[] | undefined,
	target: HostTarget,
): boolean {
	return targets === undefined || targets.includes(target)
}
```

Schema 与语义不变量：

- **省略（`undefined`）= 开放世界可移植**：表示插件遵守可移植契约，适用于当前及未来所有满足引擎基线的 Host 入口。
- **显式声明（非空、无重复数组）= 封闭白名单**：元素仅限 `HostTarget`。**禁止空数组 `[]`**（任何平台均不可运行的包无发布语义）。即使列出全部三项也代表“仅支持这三类入口”，不会自动覆盖未来新增的 Host（如 `deno`），因此可移植插件应省略该字段而非写全集。

### 可移植契约与两层能力分工

Pluxel 将兼容性严格拆为两层，避免把“宿主服务配置”混进“目标引擎约束”：

| 层级                         | 表达机制                                                                                                                  | 校验时点                                                                | 涵盖范围                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **层 1：模块与引擎目标**     | `package.json#pluxel.targets`                                                                                             | 包构建、lint、应用打包前、安装预检                                      | 主模块依赖闭包能否在目标引擎加载，以及是否依赖平台特有运行模型（原生扩展、长连接 TCP、进程常驻状态、`cloudflare:*`） |
| **层 2：宿主服务与持久能力** | `pluginPackages`、`ctx.fs({ durable })`、`ctx.tinybase.open({ durable })`、Vault、`defineNodeModule` / `defineWorkerTask` | Host 装配期与运行期（可观测错误如 `ENOTSUP`、`DURABILITY_UNAVAILABLE`） | 持久存储挂载、数据库驱动、可选 Node Worker 服务等具体宿主装配能力                                                    |

由此确立两条明确边界：

1. 省略 `pluxel.targets` 的插件只使用 ECMAScript、[移植表](../../docs/host/runtime-portability.md#移植到新的-js-引擎)列出的 Web 与引擎基线及 Pluxel 公开 API；有持久性或寿命前提的资源经 Pluxel API 显式申请（[文件系统](../../docs/plugin-development/fs.md) · [TinyBase](../../docs/plugin-development/tinybase.md)）；不依赖进程常驻内存状态或生命周期外后台定时器。
2. `defineNodeModule` 与 `defineWorkerTask` 产物由宿主 Node 服务承载（见[Node 制品](../ARTIFACT_BUILD.md#node-declarations-与-native-owner)），属于层 2，不参与包级 `pluxel.targets` 推断。若某插件离开本地 Node 进程本身无运行意义，由作者显式声明 `pluxel.targets: ["node"]`。

`package.json` 随 tarball 发布，应用构建、安装器与市场均已读取该文件，无需新增控制清单。

## 静态分析器：低误报规则与可审计证据链

在 `@pluxel/rolldown` 中提供单一纯分析函数 `analyzePluginTargets`，供 `pluxel build` 与 `pluxel lint` 共用。每条命中均携带结构化证据链（`Witness = { target, kind, chain }`，例如 `src/index.ts → redis → @redis/client → node:net`），确保每条诊断都能直接定位到源头。

### 高确定性信号表

不扫描易误报的全局特性探测（如跨平台库普遍使用的 `process.env.NODE_ENV`、`typeof Buffer`），仅收录模块边界的确定信号：

| 信号类型           | 检测依据                                                                                                                          | 保守推断         | 强度                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------ |
| Node builtin       | 静态导入 `node:*` 或裸 Node builtin                                                                                               | `["node"]`       | 强信号（未声明报错）                             |
| 动态 Node builtin  | `import('node:...')`                                                                                                              | `["node"]`       | 弱信号（未声明输出警告，允许有守卫的运行期分支） |
| 原生模块           | 复用 [node-module.ts](../../packages/rolldown/src/plugin-artifact/node-module.ts) 的 `.node` / `napi` / `binary` / `gypfile` 证据 | `["node"]`       | 强信号                                           |
| 平台专属框架子路径 | `@pluxel/host/sources` 等平台限定子路径                                                                                           | `["node"]`       | 强信号                                           |
| 仅 `node` 条件导出 | 外部依赖在非 Node 条件下无法解析入口，仅在 `node` 条件下可解析                                                                    | `["node"]`       | 强信号                                           |
| Cloudflare builtin | 静态导入 `cloudflare:*`                                                                                                           | `["cloudflare"]` | 强信号                                           |

### 扫描范围与非 Node 条件解析

1. **包自身主导出闭包**：扫描最终输出 chunk 的模块导入（类型导入已擦除；跳过 `defineNodeModule` 与 `defineWorkerTask` 独立制品）。
2. **保留为外部的 `dependencies`**：
   - 仅检查主导出闭包**实际引用**且位于 `dependencies` 中的外部包；**跳过 `optionalDependencies` 与 `peerDependencies`**，避免将 `try/catch` 可选原生加速包或宿主共享 peer 误报为硬耦合。
   - 使用**非 Node 条件集** `["workerd", "browser", "import", "module", "default"]` 经 OXC resolver 解析该外部包入口，并在有界深度内检查其静态导入，单包命中首个强信号即停止以控制开销。
   - **关键判据**：只有当外部包在非 Node 条件下无法解析入口（仅暴露 `node` 条件），或在非 Node 入口闭包中依然命中 `node:*` / 原生模块时，才判定为 `["node"]`。像 `jose`、`undici` 这类通过条件导出同时提供 Node 与 Web/workerd 实现的跨平台库零误报。

推断始终取保守值：例如静态导入 `node:crypto` 保守推断为 `["node"]`，作者在真实 Cloudflare `nodejs_compat` 环境验证后可手动显式声明 `["node", "cloudflare"]`。

## 校验与写入所有权

沿用 [plugin-deps.ts](../../packages/rolldown/src/cli/rules/plugin-deps.ts#L6-L13) 与[工程原则](../DESIGN_PRINCIPLES.md#首要目标契约可读行为可观测修复可审查)确立的纪律：`pluxel build` 的 `runRules` 只自动回写纯编译派生事实（`artifactRoot`、`control`、`pluginPackages` 等），**绝不在 `pluxel build` 中自动写入作者声明 `pluxel.targets`**，防止开发期临时导入 `node:*` 跑一次构建就将包永久锁死在 `["node"]`。

| 包的状态                                                                | `pluxel build` / `pluxel lint`（只读校验）                                                                                                                                                                                      | `pluxel lint --fix`（显式写入）                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 未声明，无强信号命中                                                    | 通过（默认可移植）；若有弱信号（如动态 `import('node:...')`）输出警告                                                                                                                                                           | 不写入                                                              |
| 未声明，强信号命中且交集非空                                            | **报错**，附完整 `chain` 证据链，提示改用可移植实现或运行 `pluxel lint --fix`                                                                                                                                                   | 按 `jsonc-parser` + compare-and-rename 写入推断值并打印字段变更摘要 |
| 未声明，多条强信号交集为空（如同时静态导入 `node:*` 与 `cloudflare:*`） | **报错**，指出未隔离的互斥平台依赖，需拆包或条件隔离                                                                                                                                                                            | 不写入，报错交由作者决定                                            |
| 已声明，Schema 非法（空数组、重复值、未知目标或非数组）                 | **报错**                                                                                                                                                                                                                        | 不自动猜测，报错                                                    |
| 已声明，Schema 合法                                                     | **绝不覆盖、不收窄、不删除。** 若声明与强信号明显矛盾（如含 `embedded` 却硬导入 `node:fs`）输出警告并附证据链；若声明含 `cloudflare` 且命中 `node:*` 输出提示提醒确认 `nodejs_compat`；若仅声明 `["node"]` 但无任何命中输出提示 | 保持原值字节不变                                                    |

## 读取方与跨平台落地点

1. **跨平台应用构建插件（`pluxelTargetsPlugin`）**
   当前 [应用交付构建](../APPLICATION_BUILD.md) 的 `standalone` 与 `modules` 仅交付 Node 应用，而浏览器 Worker、Cloudflare Workers、LLRT 等非 Node 应用由各自的 Vite / Rolldown 配置打包。因此在 `@pluxel/rolldown/vite`（及 Rolldown 入口）提供轻量插件 `pluxelTargetsPlugin({ target: HostTarget })`：
   - Node `standalone` / `modules` 应用构建自动内置 `target: 'node'`；
   - 非 Node 应用（首批接入 `projects/host-targets` 的 Chromium Worker 与 workerd 配置）在 Vite/Rolldown 配置中显式挂载 `target: 'embedded'` 或 `'cloudflare'`；
   - 插件在 `resolveId` 阶段沿已解析文件定位所属 `package.json`（按包根缓存），对声明了 `pluxel.targets` 的所有直接或传递插件包执行 `isCompatibleWithTarget`；Schema 非法或不兼容时在打包前直接报错，包含包名、声明值、当前目标与引用链。
2. **Package Manager 安装预检**
   托管安装运行在 Node Host，对候选包先校验 `pluxel.targets` Schema 合法性，再执行 `isCompatibleWithTarget(targets, 'node')`；非法或不含 `node` 时拒绝安装，未声明则接纳。[Package Manager](../../docs/plugins/package-manager.md)
3. **市场展示**
   市场直接读取并展示 `package.json#pluxel.targets`（未声明显示为“跨平台”）。官方插件在[三端示例](../../projects/host-targets/README.md#构建与验收)中取得的冒烟验收记录（已验证入口与日期）属于市场/CI 侧观测元数据，由市场侧索引独立维护，不写入插件包 `package.json`。

Host 启动期不读取 `pluxel.targets`，保持零启动开销。

## 官方插件的处理

| 插件            | 处理                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------- |
| Auth            | hash、随机数与 HMAC 改用 WebCrypto；密码哈希的 `scrypt` 无对应 WebCrypto 算法，改用纯 JS 实现前量测登录延迟 |
| Cache、Rates    | `createHash` 改用 WebCrypto 或纯 JS 实现；`crypto.subtle.digest` 为异步，同步调用点随之调整                 |
| Redis           | 经 `redis` 依赖在非 Node 条件下命中 Node builtin，通过 `pluxel lint --fix` 声明为 `["node"]`                |
| Package Manager | 经 `@pluxel/host/sources` 与 `@pnpm/napi` 命中，通过 `pluxel lint --fix` 声明为 `["node"]`                  |
| Storage         | 先按包级声明为 `["node"]`；若需在非 Node 平台使用 S3 后端，后续拆出独立 S3 插件包，不提前引入子路径级声明   |

## 实施顺序

1. 清理 Auth、Cache 和 Rates 中可由 Web 标准替代的偶然 Node 耦合。
2. 在 `@pluxel/rolldown` 实现 `analyzePluginTargets`（含非 Node 条件外部依赖解析与结构化证据链）及 Schema 校验，接入 `pluxel build` 只读报错与 `pluxel lint` / `--fix`，用 Redis、Package Manager、Storage 与跨平台条件导出库验证准确性。
3. 提供 `pluxelTargetsPlugin({ target })`，接入 Node 应用构建、`projects/host-targets`（Chromium Worker / workerd）及 Package Manager 安装预检，同步插件包文档与模板。
4. 市场读取并展示 `pluxel.targets`。

## 待判断的问题

- **外部依赖遍历深度上限**：非 Node 条件闭包检查的默认包跳数上限（如 2–3 层）与单包文件访问上限，需在真实依赖图上实测构建耗时与漏报率后定值。
- **是否需要按导出子路径声明**：目前仅 Storage 同时包含 Node 本地后端与可移植 S3 后端，先保持包级声明，等出现更多同类场景再评估拆包与子路径声明。
- **`embedded` 的细分时机**：浏览器 Worker、LLRT 与 React Native 存在能力差异，等出现只支持其中部分引擎的真实插件后再决定是否细分。

## 验收

- Auth 迁移前运行 `pluxel build` 或 `pluxel lint` 报错并给出指向 `node:crypto` 的完整引用链，且不修改 `package.json`；运行 `pluxel lint --fix` 写入 `pluxel.targets: ["node"]`。迁移到 WebCrypto 并删除该字段后，构建与 lint 均通过，且在三端示例的 Chromium Worker 与 workerd 中通过验收。
- 引用条件导出跨平台依赖（如 `node` 条件用 `node:crypto`、`default`/`workerd` 条件用 WebCrypto）的插件包在 `pluxel build` 与 `pluxel lint` 中零误报。
- 作者手写 `["node", "cloudflare"]` 后，重复运行 `pluxel build` 与 `pluxel lint --fix` 保持 `package.json` 字节一致，仅在命中 `node:*` 时输出确认 `nodejs_compat` 的提示；手写 `pluxel.targets: []`、重复项或未知目标值时直接报错。
- Redis 声明 `["node"]` 后，挂载了 `pluxelTargetsPlugin({ target: 'cloudflare' })` 的 Cloudflare 应用构建（无论直接引用还是经其他插件传递引用）在打包前报错，包含包名、声明值、目标入口与引用链。
- Package Manager 预检拒绝 `pluxel.targets: ["cloudflare"]` 及 Schema 非法的候选包，接纳未声明的包。
- 可移植插件申请 `ctx.fs({ durable: true, writable: true })`，在 Cloudflare Host 返回 `ENOTSUP`，在挂载持久后端的 Node Host 可读回重启前写入的内容。
