# Workbench 与 Node 制品编译

Rolldown 将 server 声明编译为 browser producer/Content 和 Node artifact，Host 按已接纳 definition 读取制品。公开用法见 [Workbench](../docs/workbench/index.md) 与 [Node artifacts](../docs/plugin-development/node-artifacts.md)，运行/更新见 [Workbench](WORKBENCH.md) 与 [HMR](HMR.md)。Workbench 通过 `@pluxel/rolldown/internal/workbench-ui` 构建 UI 制品。

## Workbench source declaration

semantic pass 在 TS 擦除前读取 `workbench.define({ owner, moduleUrl, entries })`，用 `owner`（`PluginRef`）对应的 canonical Plugin definition 与 entry key 生成 identity。它相对 `moduleUrl` 指定的源码模块解析 `document` 和 `renderer`，读取 Content 的可选 `slots`，并与运行时共用路径和 placement 校验。View 的浏览器 descriptor 投影包含完整的已验证 placement（保留纯字符串 `icon`，不携带字形数据）。

配套的 `workbenchIconsPlugin`（`packages/rolldown/src/workbench/icon-lowering.ts`）同时安装在 `tsdown/pipeline.ts` 与 `vite/pluxel.ts`，覆盖插件包 `vp pack`、`standalone` / `modules`、`@pluxel/host-vite` 开发服务与 `definePluxelVitestConfig`。它在 transform 阶段静态求值模块顶层 `workbench.define(...)` 及其跨模块纯 helper 中的 `placement.icon` / `group.icon`（含外部包的 `Attachment.place(...)`），依据纯构建期依赖 `@iconify-json/tabler` 的 outline-only 索引校验规范名（拒绝 `-filled`、官方别名与动态表达式，并给出规范名或编辑距离候选提示；同一校验也接入 `pluxel lint`），将去重并排序的 `WorkbenchIconGlyph` 映射经 `@pluxel/workbench/internal/toolchain` 的 `__attachWorkbenchIcons` 注入编译产物，同时将跨模块 helper 加入 Vite/Rolldown watch 图。`scripts/sync-workbench-icons.mjs` 维护 `@pluxel/workbench` 的纯类型 `WorkbenchIcon` 联合与 `@iconify-json/tabler` 同步。

Markdown 由 build-time CommonMark/GFM+directive compiler 生成有界 portable AST。HTML、图片、不安全/相对链接、task list、frontmatter、非法 slot topology 和不支持语法拒绝。data/action 只 lower metadata，真实 schema 留在 server；Markdown 加入 watch graph，但源码/parser 不交付 server/browser。

同 definition 的 renderer 合为一个 `WorkbenchFederationProducerPlan`，每项生成稳定 `./views/<key>` expose 与 React Bridge。Content 独立成为 definition-scoped immutable set；Content-only 不启动 MF builder、不检查 React/Mantine。生成器拥有 owner/remote/expose/public path/manifest/shared/Bridge，作者只声明业务。

同一次 Workbench 语义编译内，`WorkbenchGraphInputs` 按路径共享 realpath、文件字节和 renderer 分析，按导入目录和请求分别记录运行时与类型解析。每个 producer 独立遍历依赖，单独维护跳过的 definition、包解析记录和 revision。下次编译重新读取文件、解析依赖并计算版本。只有规范路径和源码全文都相同的模块可以复用上次的导入分类、位置和渲染器调用标记。候选接纳时替换这份记录，回滚时保留原记录。回归见 [workbench-semantic-lowering-unit.test.ts](../packages/rolldown/tests/workbench-semantic-lowering-unit.test.ts)。

Mixed Content/View 的 Bridge 只 import renderer identity projection。renderer 直接静态 import definition 时改写到 projection，dynamic/间接 import 拒绝。sentinel 检查 JS、source map、dynamic types，确保 schema/handler 不泄漏。UI entry 不进 server；browser graph 仅用 browser-safe definition、capnweb 类型、Workbench/react 和 UI peers，不带 Plugin implementation、Context、database 或 Node API。

### Node declarations 与 native owner

module-level `defineNodeModule({ moduleUrl, entry })` 和 `defineWorkerTask<Input, Output>({ moduleUrl, entry })` 共用唯一 `pluginArtifactBuildPlugin`，在同次 server transform 收集已 lower plans/declarations（服务类 `NodeModules`、`Workers` 声明 `access = 'owner'` 且不暴露公开 `.ctx` 字段）。Node 输出 `dist/artifacts/node/<key>.mjs`，与 Workbench 分开 identity/revision/validator/target，只共享编排和有界接纳。`workbench: false` 跳过 renderer/Markdown compiler/accessor。

Node artifact 为单文件 ESM：普通 JS/TS 依赖内联，拒绝 Pluxel runtime/Core value import、CSS/browser asset 和嵌套声明。受控 native residual 必须由发出 import 的最近 package 在 direct dependencies/optionalDependencies 声明，并具有 napi/binary/gypfile 或 .node entry 证据。未声明与同名多 entry 解析拒绝。

JSX/TSX 的依赖分析和构建使用相同的 OXC 生产模式。分析保留作者源码和显式导入，将 JSX 转换新增的运行时导入纳入同一份依赖快照、哈希与构建。回归见 [node-module.test.ts](../packages/rolldown/tests/vite/node-module.test.ts)。

static default/named native import 转为 owner-aware bridge：定位 entry package，沿源码 package chain 逐层将包清单解析为物理路径，再从实际 owner manifest 调用 createRequire。声明按包名校验，桥接与部署追踪都保留导入的完整子路径。这样在 pnpm 隔离安装下，每层都能找到自己声明的依赖。拒绝通过 `require()`、动态导入、命名空间导入或 `export *` 引用 native 依赖，最终静态 import 只留 Node builtins，`onNativeResidual` 向部署报告 binding。workspace 选 `@pluxel/hmr`、发布包选 publishConfig default，同用 validator。Worker 的 default export 与调度协议由 services/workers 拥有。

[`artifacts/`](../packages/rolldown/src/artifacts/) 构建独立制品，[`workbench/`](../packages/rolldown/src/workbench/) 负责 producer 与 Content 编译。

## Development compiler

Vite 附件按插件定义复用上一批已接纳的编译结果。声明模块与其引用的编译事实必须仍然相同，且本批变更未命中 renderer 的运行或类型输入、翻译、样式和 Markdown。命中后重新分析该插件的所有入口。新增或删除路径、未知输入、完整更新和缺少来源清单的内容会扩大验证范围。新候选按当前选中的发布声明合并复用项与新结果，因此只撤回真正消失的定义。候选失败不发布缓存，重试会重读受影响的磁盘声明。

Workbench 编译仅消费 shared semantic pass 的完整 plan：

1. 按 definition/build revision/build root 去重，核对 renderer/Markdown graph hash 与 plan revision。
2. 同步 materialize Content，复用已验证 memory/disk producer；准备结果保持独立候选。
3. graph 接纳时同步提交 topology/Content/可用 producer。缺 producer 时撤旧 federation pointer，保留 placement 并显示 building。
4. 缺失 producer 后台构建；完成后核对 desired revision/epoch，作为 producer+同轮 Content tuple 原子提交；失败只发布 failed/message。
5. 校验 Manifest/Snapshot、exact exposes/shared/assets 和 Content digest/plan，进入有界 disk cache；stale/superseded 不能提交。

同 cache root 的 DTS/Vite transaction 串行，producer 成功提交使 session epoch 失效并整页 reload。building/failed 状态可轻量刷新；Content 不另设 reconnect 或页内 remote replacement。并发 slot/cohort 与接纳时点见 [HMR](HMR.md#构建并发与发布权限)。

Node 的 OXC 源码图同时给出可达源码、i18n 项目和 native owner。静态可解析的 `import` 与 `require` 分别按对应条件选择依赖入口。显式 JS 路径优先匹配原文件，缺失时按目标分析共用的扩展名映射查找 TS 源码。[createOxcFileResolver](../packages/rolldown/src/resolver/oxc.ts) 的文件解析结果在单次源码分析内复用。普通解析未命中时，按导入方文件查找 TypeScript 路径映射。制品缓存键包含源码、各导入方按请求种类选中的入口和 i18n 指纹。打包使用同次分析得到的入口与源码，原生桥接按所有者路径和完整导入路径合并具名导出。如果打包时解析到了分析之外的物理文件，构建失败，避免将未计入指纹的内容写入缓存。Vite Host 观察这些源码和 i18n 的权威输入，在 HMR 批次内接纳制品。独立 Host 可启用自己的文件监听。并发消费者可共享编译，每个消费构建仍独立写自己的输出并报告 residual。bridge 相对路径按最终 artifact 位置计算，output 到 package root 的布局进入缓存签名。

开发和测试宿主显式配置 `nodeModules({ root })` 或 `nodeModules({ resolve })` 时不接源码编译器。默认装配优先使用 Host 已登记的 loaded owner。直接导入发行包时，声明中已写入的 `artifactKey` 选择该声明模块物理包的 Node inventory。绑定时核对已知的 Plugin 包名，复用[生产制品清单校验](../packages/services/src/node/packaged-artifacts.ts)并验证制品的物理归属。并发绑定共享正在进行的清单读取，后续新绑定重新校验。此路径不导入编译工具、不监听源码，也不在失败时尝试源码。仅未写入 key 的声明进入源码 HMR。

standalone 的 source resolution 选择 `@pluxel/hmr` 后仍执行 production lowering/conditions。部署根拥有已追踪 residual，bridge 从发行 root manifest 解析；普通包/开发继续 package owner chain。owner 模式和相对布局都进入签名。

### 解析根与缓存身份

entry literal 相对声明模块解析；lowering 在 owning package 的 `.pluxel/workbench-generated` 生成 Bridge，plan 保存 package-relative path。producer root 解析源码/依赖；application root 是 Vite root，决定 shared winner、compatibility signature、MF export detection；两者最小公共祖先作为声明 rootDir。入口、source graph 和 root 均来自真实解析，不接受第二套目录发现或 runtime fallback。

源码图通过 `ensureParaglideForImport` 校验包清单并在解析前准备 Paraglide 产物。制品 revision 包含实际参与的 inlang 设置和消息指纹，watcher 跟踪同批输入和已配置但尚未创建的文件。`.pluxel/i18n` 是可重建缓存，进程内合并同包编译，成功后逐文件替换有变化的输出。producer 构建以绝对 producer root 准备生成模块，并复核所用输入指纹与计划一致。

## Production build

| 输出                                               | 位置                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| producer manifest、remoteEntry、chunks、CSS、types | `dist/workbench/<producer>/<revision>/`                                             |
| Content plan                                       | `dist/workbench/content/<definition-digest>/<content-set-digest>/content-plan.json` |
| 根索引                                             | `dist/workbench/pluxel-workbench-producers.json`、`pluxel-workbench-content.json`   |

发布包和应用直接消费预编译 Content，不需 src/*.md。cache/build revision 包含已解析 UI 图、实际 metadata/subpath、fixed shared compatibility、compiler version，无关 lockfile 不参与。依赖声明按包追踪。仅有 CLI、类型、子路径或平台二进制的包也将 manifest、实际版本和传递依赖计入 revision。声明了 runtime 根的包必须能解析该入口。未安装的 optional dependency 和可选 peer（含断链）在图中记录缺席，源码直接导入不可用的已安装包入口则报错。

standalone 选择精确固定 catalog：parser 保留 constructor lexical binding，semantic pass 从源码/已编译 ABI 映射 canonical definition，缺失或歧义失败。renderer/Markdown 读取前及 final assembly 都按该集合筛选；依赖 inventory 只接纳最终 server 模块中有 compiled ABI 的定义。本轮源码输出拥有对应 definition，其他 built definition 仍读其真实 owner，可在同包并存。未选 definition 不读取或复制制品树，已选 inventory 仍完整解析并验证 digest/collision；modules/插件包交付各自公开定义。

fixed shared/React ancestry/CSS 由 [Workbench](WORKBENCH.md#mf2-与-react-bridge)维护。application root 解析全部 Shell peers，producer 的 React/Workbench/Mantine 精确匹配 winner。开发用 source+development，生产源码用 source+production，distribution 用 built exports；builder 的 `packageMode: source` 明确选择路径，不按 dist 是否存在猜测。低层 builder 固定 Vite/shared/Bridge/并发/cache policy。

Rolldown 发布制品内联 Workbench transport 规则和 Host shared-runtime metadata 叶子。Workbench target 通过 manifest、catalog 与实际安装版本检查后生成 Cap’n Web 版本事实。compile 的输入包含这两个叶子和 Host manifest，静态应用与 native 装配按能力准入绑定 Host 的运行时。

全部 fixed shared 为 `import: false`，无 producer fallback。MF Vite used-export facade 曾遗漏真实 Mantine named exports：builder 在 expose analysis 前加内部 marker 的 bare side-effect import，后置删除，完整 shared surface/marker 均不打包。移除适配须以真实 Mantine producer 验证，即使升级上游也保留此边界。

Dynamic types 使用 MF 默认 tsc。开发默认省略，只验证 browser runtime；production/required 生成并验证 api/zip，缺 types/manifest/asset 即失败。required DTS 使用 producer-scoped `tsBuildInfoFile` 和串行 cache transaction；源码编译构建默认复用持久化 Vite/MF 增量缓存，并将校验通过的不可变 producer 产出缓存在 `.pluxel/plugin-artifacts/workbench/`，在 `clean: true` 清空 `dist/` 后无需重跑嵌套 Vite 与 MF DTS。production 无 `sourcesContent` 内嵌源码 map，host-vite 保留开发 map。

Fonts 根入口保留静态 definition/publication，server DTO 仅在 RPC 快照读取时加载。纯 snapshot 类型单独维护，声明 shared chunk 不连 RPC；Typst 的 Fonts required constructor 仍为 direct value import。

### Node 输出选择

freezer 在 headless/workbench 都收集可达 Node artifacts，deployment 记录 key/file/SHA-256。native residual 从 bridge owner manifest 按 Node require 条件解析，再交 nf3 追踪实际 CJS/传递依赖，因此只在 worker 中出现的 binding 也能搬移运行。

compiler 把 artifact keys 写入 Rolldown module meta，builder/assembly 只选最终 rendered module 的引用，全部原始 module IDs 共同参与；query alias 被裁剪不覆盖仍存引用。source 引用读本轮输出，built 引用读实际 owner 的 inventory，不读取未引用旧 dist。source/built 同 key 必须 bytes 一致，未知目标文件也不能覆盖已选制品。

`@pluxel/core/federation` 是 Host-vite/Rolldown/Host 直接依赖的中立 build contract。

## 验证边界

声明回归覆盖 exact identity、browser 无 schema/handler、Content-only 零 MF、native owner chain。真实 Vite 验证双 producer/不同 root、同 output/cache 排序、superseded/迟到拒绝；生产验证 Manifest/Snapshot、digest、types、无 fallback，并从搬移后的发行目录加载 native residual。

## Loaded owner 的运行时读取

modules 的 `pluxel-modules.json` 记录编译 definition/chunk/SHA-256；工厂登记实际输出 URL，Host 在 service prepare 前验证。`artifactRoot` 只定位制品，不产生身份。

Node 的 `pluxel-node-artifacts.json` 即使为空也输出，Workbench 沿 producer/content inventory 验证。声明 nodeArtifacts/workbenchArtifacts 能力后，缺 inventory、坏摘要、重复或 realpath 越界均失败。未启用能力不创建 backend/compiler/watcher，native readers 不依赖 Vite/Rolldown，Vite 附件也使用同一 loaded owner。
