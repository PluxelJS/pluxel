# 测试设施与验证边界

作者用法见[插件测试](../docs/plugin-development/testing.md)。测试设施复用生产 Host、compiler 和服务；本页记录它们的组合、关闭和任务缓存规则。

## Boundary selection

| 行为                                  | 验证入口                            |
| ------------------------------------- | ----------------------------------- |
| 普通领域函数/对象                     | 直接调用                            |
| 纯 Cap’n Web target                   | 原生 RpcStub 与资源协议             |
| Plugin DI、配置、lifecycle、服务      | `@pluxel/test`，显式选 services     |
| Core graph 内核                       | `@pluxel/core/internal/test`        |
| 应用 wiring                           | 固定 catalog 的装配测试             |
| 来源、HMR、carrier/browser/deployment | 对应真实 launcher、Vite、连接或制品 |

在拥有行为的最小边界断言一次；增加 carrier/browser 只用于它们自身的风险。public test host 不暴露 root/transaction/backend，Core 不反向依赖作者组合包；当前在线状态由既有[开发控制台](../docs/development/dev-console.md)检查。

[契约入口测试](../docs/plugin-development/testing.md#验证构建后的契约入口)（`assertContractExports`，从 `@pluxel/test` 根入口导出）在独立 Node 进程通过包自引用导入已构建的子路径。加载钩子记录第一次导入的实际依赖并拒绝提前加载根入口。测试指定再导出名称时，撤下钩子后再导入根入口，逐项核对对象身份。构建器只核对公开入口与制品，不按路径名推断隔离要求。`@pluxel/test/fixtures` 仅暴露公开隔离夹具契约（不泄漏内部 `vfs`/`FsFixture`），为 `fsp.readFile`/`fs.readFileSync` 提供完整编码重载，且 `TestFixture` 同时提供 `.close()` 与 `Symbol.asyncDispose`。[实现](../packages/test/src/contract-exports.ts) · [负例](../packages/test/tests/fixtures.test.ts) · [权限包产物回归](../packages/rolldown/tests/permissions-published-contract.test.ts)

## Unified author test host

`@pluxel/test.createTestHost()` 异步组合生产 `createHost`，services 默认 `[]`，按需显式组合单项安装器。Vault 默认显式选择隔离的可写加密后端，应用配置沿用生产 Host 的 `coreConfig`、平铺 `plugins`（裸类 / 裸 fork / `plugin(...)`）与凭据输入契约（含 `inlineSecret`）。Core 内建 FS、托管状态与 Vault；FS 默认 InMemory，`coreConfig.zenfs` 选择持久 backend，顶层 `document` 控制文档读写。`options.plugins` 仅提供绑定与配置/策略输入，若对节点指定 `autoStart: true` 或设置 `options.policy?.defaultAutoStart === true` 会直接抛出 `TypeError`。

作者 Host 与 Core `createCoreTestHost` 均直接接收 `PluginTestTarget = PluginConstructor | PluginFork`（例如 `host.start(CounterPlugin)`、`host.start(RegionPlugin.fork('east'))`），并在 `declare static readonly $spec` 提供配置 Schema 时为 `initialConfig`/`seed`/`patch` 推导强类型输入。Core testing/test-primitives 在规范化前从私有 WeakMap 取 constructor，验证 identity/当前实现后交原候选装配；对目标做 spread、`Object.assign` 或跨 realm 复制直接抛 `DetachedPluginTargetError`，JSON/parse 或控制描述符不能提供源码实现，replacement 后旧目标仍 stale。字面量 batch 保留准确实例元组；`CoreTestHost.dispose()` 与 `close()` 对齐关闭语义。`@pluxel/test/unsafe` 的 `lowerTestReplacement(..., { forkable: true })` 支持为测试替身声明可 fork。

constructor 仅用于 catalog.add/remove、replaceDefinition、全局 provider default 等实现声明；dependency override 的 `token`（取代旧字段名）与 `consumer`/`provider` 使用源码目标或构造器，重复按 identity+精确实现判断。raw graph harness 的白盒 constructor 装配属于内部测试。

`workbench: true` 增加 Management、测试 backend 和本地 RPC driver，不再要求显式安装 `elysia()`（Management HTTP 传输仅在同时安装 `elysia()` 时挂载），与 `management: false` 冲突。关闭 Workbench 不初始化 backend；HTTP/commands driver 调真实已安装服务，缺失 `elysia()`/`commands()` 时给出清晰的 `[pluxel/test]` 诊断。`@pluxel/test` 公开导出 `WorkbenchOpenedLocalEntry`（同时实现 `dispose()` 与 `Symbol.dispose`）与 `WorkbenchOpenableEntry`，并按显式 `resolveCommittedTarget` 解析提交目标。服务声明与 installer 分离，使无服务 Host 不加载可选 Commands runtime。

无显式产物来源的 Node 服务接正式按需源码 compiler，组合层拥有其关闭；显式 artifact source 保持制品路径。Vitest plugin 只影响 test module graph，独立 Node artifact 自己编译。test 包声明实际安装依赖，生产包不依赖 test。

测试 draft 只负责断言、目标和同步回调作用域，写入/graph commit 仍由 Host。driver 拥有 body/RPC handle/lease，泄漏在关闭时报告并继续其余清理。关闭先同步拒收、drain invocation，再经 `beforeClose` 释放 Workbench lease，最后关 body/graph/services。内部 fixture 从 services/internal/test 导入。

## Vitest preset and bootstrap

`@pluxel/test/vitest` 的 definePluxelVitestConfig 是唯一 preset，原生 Vite/Vitest 配置在顶层，source lowering/extraction 参数在 pluxel namespace。

配置模块先于 `resolve.conditions` 求值，因此 source overlay 的任务先执行 pluxel source build `--package` `@pluxel/test`，再从正式 export 加载 preset。只构建该 owner 的真实前置（含 Services/Workbench 发布入口），不预构整个 source closure；构建不表示服务初始化。配置加载后 preset 为测试图设置 `@pluxel/source`、`@pluxel/hmr`；若调用方传入冲突的 `resolve.conditions`，preset 会明确拒绝而不会静默覆盖。Services 的测试入口声明源码导出时，Vitest 内联 Services。归档和发行包使用 Node 加载该包，使测试 Host 和已打包 Plugin 使用同一套服务类。

SSR 条件会进 worker Node --conditions；不得全局加入 import，Node 需按每次 import/require 选择分支，否则 pg 等 CJS 内部会误载 ESM。[`packages/test/tests/vitest.test.ts`](../packages/test/tests/vitest.test.ts) 在真实 Vitest worker 中以原生 require 验证分支选择。

## 回归取舍与验证所有权

保留测试前，先明确哪条契约失效时调用方会看到什么结果。由拥有该行为的入口验证，例如重启后旧句柄拒绝调用、文件写入失败后已确认内容仍可读。相同前提和结果用一个场景验证，失败阶段、资源归属或传输方式引入独立风险时再增加用例。

框架回归从可执行的使用路径出发。插件作者装配和重连依赖见 [Core 生命周期](CORE_LIFECYCLE_SEMANTICS.md#不变量矩阵)，宿主读取、保存和重开见 [配置验证](CONFIG.md#验证)，操作员的回执与状态见 [Host](HOST.md#http-与管理页面)，编辑与关闭见 [Workbench](WORKBENCH_FLEXLAYOUT_VALIDATION.md)。同一条路径用足以暴露失败的 fixture，各处复用已有 Host 或传输接线。

- 重用同一组前置和资源来验证一个完整的操作序列。纯函数可以用表格覆盖代表输入。涉及进程、构建产物或 Host 的契约使用对应真实边界。
- 性能用代表性负载衡量。图和缓存的功能回归断言结果，内部索引、遍历次数和缓存布局可随实现调整。
- 用应用结果、事件或可控的 Promise 等待状态变化。只在验证超时或定时调度本身时推进测试时钟，外部文件和跨进程变更等待可观察的结果。
- 纯类型用 `.typecheck.ts` 后缀，由所属包的 typecheck 验证。验证 preset 行为时执行真实配置。
- 编译归 Rolldown，CLI 测真实 bin/产物，协议复用生产 adapter；连接/背压/关闭在 carrier 验证。
- exports/依赖/目录政策归 [Governance](GOVERNANCE.md)；迁移完成后删除专用旧符号检查。
- 模板/独立安装走对应 smoke，不用 manifest 文本代替行为。
- start/require 返回 raw instance；caller attribution/admission/withdrawal 需真实 Consumer dependency。
- Host 用 await using，RPC lease 用 using；操作结算后直接断言，仅外部 eventual observation 用 expect.poll。

### 目录与 fixture

用例从所属包的 `tests/` 查找，目录用行为命名。Core 的插件生命周期在 `tests/plugins/`，Host 的配置操作在 `tests/config/`，Workbench Shell 的文档操作在 `shell/tests/workspace/`。发行包验收从包脚本进入。

一个场景独有的短输入直接写在用例旁。复用的装配由共享这些前置条件的用例持有。编译器、浏览器和子进程读取的输入保留独立文件，并由调用处定位。存储测试需要原生临时目录时，可用 `await using` 持有 `createDiskFixture()` 创建的目录，让先打开的目录在 Host 关闭后释放。

## CI scheduling and cache

CI 先运行轻量的 `changes` 路径分类作业，再将 `workspace:ci` 按资源与依赖画像拆为 9 个并行 shard，最终由 `Verify` 汇总（`changes` 与 `repo-checks` 必须成功，其余条件 shard 接受 `success` 或 `skipped`；`push` / `workflow_dispatch` 开启全部 shard）：

- `ci:core`：运行治理检查、`worksplit:native:check`、非 vendor 补充类型检查（`ci:typecheck-extra`）及核心包/CLI/Workbench 测试（其中 `@pluxel/host` 仅跑 `check-tests-node`，不安装 Chromium）。
- `ci:browser`：单独安装并按 `playwright-core` 版本缓存 `~/.cache/ms-playwright`，运行 `@pluxel/host#check-tests-browser`。
- `ci:vendor`：独立执行 `vendor/*`（`eventure`、`pncat`、`@worksplit/*`）的构建、类型检查与测试。
- `ci:rolldown` / `ci:services-vite`：各自独占 16 GiB runner，以 `--concurrency-limit=1` 与 `PLUXEL_TEST_MAX_WORKERS=2` 运行重集成测试。
- `ci:plugins`：启动 Redis，执行插件测试与 Typst WASM 短测（`ci:smoke`），与仓库级检查解耦。
- `ci:repo-checks`：始终执行；包含 `ci:checks`（`ci:fmt` + 按域缓存的 `ci:lint:packages`、`ci:lint:plugins`、`ci:lint:projects` + `lint:applications`）、`source-declarations:check` 与 `ci:emitted-declarations`。
- `ci:apps` / `ci:docs`：拆分示例应用与 Plugin Market 构建测试，以及独立文档站 `pluxel-docs` 构建与类型检查。

各 shard 使用隔离的 `vp-task-v3-<scope>` 缓存键；`finish-ci` 总是上传 `ci-task-report-<scope>`，并在 `vp run --last-details` 显示 `0 cache misses` 时跳过重复保存 `vp-task` 缓存以避免无界膨胀。包内测试分层方面，`packages/host` 拆为 `unit`、`integration`（聚合为 `check-tests-node`）与 `browser`（`check-tests-browser`）；`packages/workbench` 在根 `vitest.config.ts` 统一为 4 个 project（`package`、`shell-node`、`shell-ui-unit`、`shell-ui-integration`）；`rolldown`、`services`、`host-vite` 按 `unit` / `integration`（以及 `rolldown` 的 `integration-workbench`）分 project 并以 `pool: 'forks'` 隔离状态。复现命令与报告位置见[工作区工具链](../docs/development/workspace-toolchain.md#github-actions-ci-配置)，任务边与缓存配置见[工作区任务图](CLI_WORKSPACES.md#工作区任务图)。

独立发行包验收由 [`.github/workflows/release-smoke.yml`](../.github/workflows/release-smoke.yml) 承担：在 `main` 推送、每日定时、`workflow_dispatch`、PR 带有 `release-smoke` 标签或变更触及打包契约文件（`packages/*/package.json`、`packages/*/vite.config.ts`、`packages/cli/templates/**`、`packages/create/template/**`）时触发。`pack-tarballs` 先一次性编译并运行 `scripts/pack-release-tarballs.mjs --out .release-tarballs` 上传 tarball 产物，随后 `smoke-packages`、`smoke-delivery`、`smoke-templates` 三个作业并行下载并通过 `PLUXEL_RELEASE_TARBALL_DIR` 复用同一批包，避免重复打包。

### 缓存输入与输出

cache 在当前 checkout 的 `node_modules/.vite/task-cache`，worktree 独立，CI 按键复用。`repositoryTasks` 默认使用 `{ auto: true }` 并为每条以 `/**` 结尾的正向 `output` 自动排除 `!pattern`、`!dir` 及其中间父目录前缀，同时排除 `.pluxel/plugin-artifacts`、`.pluxel/workbench-generated`、`node_modules/.vite`、`node_modules/.vitest-cache` 的目录与其内容。对调用 `readdir('.')` 扫描包根或在 `node_modules` 下写入临时文件的工具（如 Workbench `compile-web` / `check-native`、Docs `compile` / `generate:playground-types`、Plugin Market / WXT / LLRT 构建以及启用 Vitest `typecheck` 的 `@pluxel/kit#check-tests`），在 `cache.input` 中声明 `{ auto: false }` 并列出完整显式输入，由 `repositoryTasks` 剥离 `{ auto: false }` 且省略 `{ auto: true }`，避免目录列表变化引发假 miss。否定 glob 优先，不能靠后续肯定重新纳入；分阶段展开后再应用默认。根 `vite.config.ts` 的确定性检查与域级 typed lint（`worksplit:native:check`、`catalog:check`、`governance:check`、`lint:applications`、`ci:typecheck-extra`、`verify:typecheck`、`source-declarations:check`、`emitted-declarations:check`、`ci:emitted-declarations`、`ci:lint:*`、`ci:smoke`）同样采用显式输入缓存。

`check-tests` 默认构建包清单声明的工作区依赖。使用 `@pluxel/test/vitest` 的包通过开发依赖引入 preset，自定义 `dependsOn` 时需覆盖实际使用的构建入口。`@pluxel/test` 自测和 Kit 的安装测试显式依赖各自的 `compile`。

Core 和 Host 的库构建缓存排除包内 `tests/`。Services 的 `compile` 通过 `pluginPackage()` 执行[包源码检查](TOOLCHAIN.md)，符合检查范围的测试文件与 `.gitignore` 仍是构建输入。

不同产物各有 task/output，用依赖相连。Vite Task 将 && 拆为缓存步骤，CSS 生成不能与后续 pack 共用 dist/**，避免恢复覆盖/叠旧文件。消费本包发布制品的 test 显式依赖本包 build，失败/超时子进程也须回收。governance 用真实 vp run 验证冷恢复、source/dependency 变化、阶段输入、输出内保留输入以及 `{ auto: false }` 下的 `readdirSync('.')` 缓存命中。

嵌套 vendor Vitest 5 缓存按最近 lockfile 失效，根依赖/patch 更新后旧模块可用 `vp run --ignore-depends-on --no-cache @worksplit/react#check-tests --clearCache` 清理所属缓存，再正常测试。

Worksplit react/split-view/demo 为根成员，原生补丁由根 patchedDependencies 应用；`vp run worksplit:native:check` 在源码 build 后检查 Shell/Typst 实际安装、唯一实例和全部补丁文件，消费者 build/dev 也检查。导航/布局/草稿关闭仍走宿主验收，支持版本和移除条件见 [Worksplit](../vendor/split-like-vscode/docs/navigation-support.md)。

### 文档与浏览器示例

docs build/dev 共用 `prepare:docs`，准备 Core/Host/Services/valibot-form/Typst 浏览器库/Takumi Markdown/Playground 类型。Typst 仅 compile-lib，依赖前置准备 Context/Eventure 声明。Twoslash 用 source conditions，其他依赖声明仍需构建，直接 import 的包须列 docs 依赖；完整 docs 交 Vite Task 缓存，不另缓存仅以示例文本为键的类型结果。

[`projects/docs/tests/typst.browser.mjs`](../projects/docs/tests/typst.browser.mjs) 由 `vp run pluxel-docs#test:examples --url <Examples URL>` 对已运行 dev/production 页面验收。默认连接已有 Playwright `ws://127.0.0.1:3000`，可用 --ws/PLAYWRIGHT_WS_ENDPOINT 指定，`--artifacts` 保存截图。只释放自己 context/连接；不安装浏览器或关闭共享服务。

Examples 首屏展示构建时生成的 Typst 排版结果，编辑、运行或打开热替换演示时启动真实 Host/Typst WASM Worker。浏览器验收检查默认运行零字体下载、缺字提示、本地字体与显式下载的字形，并覆盖首屏资源请求、慢速冷启动、编辑自动编译、离线页宽/SVG 变化、模板语法恢复、停止/重启、中文、编辑/预览双向定位和旧预览禁跳；主题切换核对 catalog 的 Theme replacement、Report restart、Typst 保留，且正文/undo/redo、Worker 和 WASM/字体请求保持。页面检查入口导航、桌面主编辑区、手机无横向溢出、热替换视图和深色截图，无源码 POST。详细 oracle 由测试脚本维护，Typst `check-wasm` 是较短生命周期回归。

Studio 已移至 [Pluxel Lab](https://github.com/PluxelJS/lab)，其测试与原生构建由消费仓维护；历史宿主验收见 [Worksplit 记录](records/worksplit-adoption.md)。

### Core 与 Host 配置基准

[`scripts/core-bench-compare.sh`](../scripts/core-bench-compare.sh) 使用工作区固定的 Node 版本对比指定 base/head 的真实 workload/scenario；workload 变化需新基线，不兼容报告失败。两个 revision 独立 worktree/install，按包内 Pack 配置依次构建 Eventure/Context/Core，避免历史整仓任务加载无关未构建插件。当前未提交内容和制品不参与。GitHub Actions 中 `core-bench.yml` 在 `main` 推送触及 Core/Context/Host 运行时或基准路径（不含 `vite.config.ts` 与 `pnpm-lock.yaml`）时运行，也支持手动 `workflow_dispatch`。为 PR 添加 `bench` 标签会立即运行一次，保留标签期间每次推送都会重新对比，移除标签即可停止后续自动复测。同仓 PR 的结果持续更新到同一条机器人评论。Core 报告单列已超过延迟阈值但采样误差过大的任务，供复测。

同一工作流在两个 revision 构建的 Host 上运行[相同的配置操作](../packages/host/bench/config-persistence.mjs)。小配置和大字段分别保存 2 个和 1,000 个 768 字节字符串，多节点文档将 1,000 个字符串分给 250 个节点。配置来源把数组视为一个叶子，宽对象场景用 1,000 个独立数字字段测量逐字段的来源报告。每个场景启动一个节点并修改一个标量。准备输入时由 Host 写出本版格式，多节点记录一次性填入同一文件。分别计时准备 Host、累计就绪、首次保存并采用、保存后读取配置与来源。随后用新 Host 重开并逐一核对保存输入，YAML 还核对目标字段之外的原文。

每个场景先在独立进程为 base 和 head 各生成一次输入。每个采样进程从输入的独立副本首次创建 Host。六轮比较逐轮互换两版的执行顺序。各轮耗时和实际文件大小随 artifact 保存。增加活跃节点数、逼近文档大小上限的测量方法见[配置性能测量](CONFIG.md#性能测量)。

PR 评论和 Actions 运行摘要共用一张结果表。Core 显示可靠回退数、百分比增幅最大的回退及待复测数，缺少可比基线时直接标明。Host 仅供参考，显示中位耗时增加和减少最多的操作及毫秒差，配对样本方向不一致时标记复测。展开对应分组可查看 Core 回退与复测任务、Core 全部测量与诊断，或 Host 各操作的中位数、百分比和配对轮数。运行日志和原始数据由表后的链接进入。

修改 shared test surface、export、runner config 或 Host close 后，运行直接 owner test/typecheck，再按受影响边界选择更外层验证。
