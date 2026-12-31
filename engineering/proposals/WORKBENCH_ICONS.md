# Workbench 入口图标统一与编译期裁剪

> **状态：已落地实施。** 公开用法见 [Workbench 入口图标](../../docs/workbench/index.md#入口图标placementicon-与-groupicon)，运行与构建边界见 [Workbench 架构](../WORKBENCH.md)、[Frontend](../FRONTEND.md) 与 [Artifact Build](../ARTIFACT_BUILD.md)。

本提案讨论如何重构 `placement.icon` 的图标体系与交付链路，在保持 Workbench 壳层视觉统一与零冗余体积的前提下，彻底解决当前固定 17 项枚举过小、上游耦合业务品牌的问题。相关边界见 [Workbench 架构](../WORKBENCH.md)、[Frontend](../FRONTEND.md)、[交互设计](../WORKBENCH_DESIGN.md) 与 [Toolchain](../TOOLCHAIN.md)。

## 现状与问题

当前 `placement.icon`（覆盖 `tab`、`route`、`panel` 及 `group.icon`）在 [entry-options.ts](../../packages/workbench/src/workbench/entry-options.ts) 中被限定为 17 项固定字符串枚举，再由 Shell 的 [WorkbenchEntryIcon.tsx](../../packages/workbench/shell/src/app/workbench/WorkbenchEntryIcon.tsx) 静态映射到 `@tabler/icons-react`。

在真实多插件应用（例如 Chimel）中，这套方案已暴露出四个结构性问题：

1. **枚举池过小，高频撞车且不表意。** 插件数量超过十余个后，监控、向量库、媒体库被迫共同挤在 `search`，沙箱执行环境被迫借用 `message-chatbot`，转发、隧道与连接器全挤在 `plug-connected`，定时调度缺少时钟图标只能借用 `history`。在侧栏折叠态（`ActivityRail` 仅展示 20px 图标）下，入口辨识度明显下降。
2. **上游枚举被下游具体品牌反向耦合。** 当前 17 项里混入了 `brand-discord` 与 `brand-telegram`，导致接入 QQ、KOOK 等其他平台时天然不对等；上游核心包既不应该持续收录厂商特例，也无法替所有下游维护品牌清单。
3. **非 MF2 壳层不能依赖远端模块渲染图标。** 当前消费 `placement.icon` 的 4 处壳层——`ActivityRail`（已固定快捷入口）、`HomeIntro`（首页快捷入口）、`PinnedApplications`（已固定应用列表）和 `RightPane`（插件详情 Tab 栏）——都在加载任何插件 MF2 bundle 之前渲染，且需要覆盖 producer 处于 `building` 或 `failed` 态的场景。
4. **预编译 Shell 无法由下游 Vite 裁剪。** `packages/workbench/shell` 作为 `@pluxel/workbench` 的预打包静态产物交付，生产模式（`modules` / 原生 `start`）直接提供预编译资产，应用还可能加载外部预编译插件包。Shell 打包时并不知道将来会安装哪些插件，因此不能指望通过“应用侧 Vite 插件裁剪 Shell 图标表”实现按需打包。

> 说明：当前 `WorkspaceNavigation` 与顶部文档 Tab 未消费 `placement.icon`，`panel.icon` 与 `group.icon` 在 schema 上已声明但尚未在 Shell 中接入显示；本提案的数据协议天然覆盖全部四类 `icon` 字段，是否顺带在导航树/面板中展示作为独立交互决策留待确认。

## 设计目标与非目标

### 目标

- **统一视觉语言：** 全工作台壳层强制采用单一图标体系——**Tabler outline**（24×24、`strokeWidth={1.7}`、`currentColor`），与 Shell 本体现有 46 处 `@tabler/icons-react` 内置图标 100% 同源，不串味、不破暗/亮色主题。
- **足够广的实用覆盖：** 开放 Tabler 完整 outline 集（v3.62.0 共 5,680 个规范图标），覆盖工程、运维、网络、数据、媒体、AI 与常见技术品牌线框，不再人工维护主观小名单。
- **编译期按需裁剪与零 Shell 字典开销：** 裁剪发生在插件编译期而非 Shell 打包期。Shell 浏览器产物移除写死图标映射表（0 KB 图标字典）；每个插件仅携带自身实际引用的图标几何数据，离线可用、首屏 0ms 渲染。
- **契约简洁与信任边界清晰：** `placement.icon` 保持纯字符串；协议层不接受任意 raw `<svg>`、HTML 片段或外部 URL；关闭 Workbench 时零运行时成本，且兼容 Node、Cloudflare 与浏览器等平台中立 Host。

### 非目标

- **不开放壳层自定义 SVG / 彩色 Logo：** 壳层图标严格遵循统一单色线框秩序。少数未被 Tabler 收录的小众品牌或自定义彩色品牌视觉（如平台账号页、机器人总览页）归各插件 MF2 页面正文自行渲染。
- **不引入 Icon Font 或外网 CDN：** 避免数百 KB 至数 MB 不可裁剪的字体包、FOUT 闪烁以及离线/内网部署不可用问题。
- **首阶段不开放多图标集混用（`prefix:name`）：** 优先锁定单一 Tabler outline 风格；底层字形传输协议与数据源解耦，未来若确有扩展需求不破坏运行时契约。

## 图标体系与数据源选择

### 为什么选定 Tabler（仅 outline）

在主流开源图标库中，实际进入决赛的只有 **Tabler** 与 **Lucide**（Phosphor 视觉精致，但工程/运维细分语义较少且与 Mantine 视觉语言需重新磨合）：

| 维度          | Tabler（仅 outline，推荐）                                                                     | Lucide                                                            |
| ------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 覆盖广度      | **~5,680 个**，运维/网络/存储/媒体/AI 全齐，且自带 300+ 同一套 1.7px 线框风格的常见品牌图标    | ~1,600 个，官方明确剔除品牌图标，多领域插件生态仍可能词穷         |
| 与 Shell 一致 | Workbench Shell 本体（46 个文件）当前全站使用 Tabler `stroke={1.7}`，**零迁移成本、100% 同源** | 需将 Shell 全部内置图标迁移至 Lucide 才能避免侧栏上下两截风格割裂 |
| 视觉规整度    | 屏蔽 `-filled` 变体、统一 `strokeWidth={1.7}` 后与 Mantine 高度契合                            | 线条更克制统一，通用 UI 精致度略高                                |

综合插件平台的语义广度、美观度与既有资产一致性，选择 **Tabler outline**，并明确排除 `-filled` 实心变体。

### 构建期数据源：`@iconify-json/tabler`

在 `@pluxel/rolldown` 中引入 **`@iconify-json/tabler`** 作为纯构建期依赖（不进入浏览器产物，不进入生产运行时）：

1. **保持包分层干净：** `@pluxel/rolldown` 是纯 Node 工具链包，不应依赖带 `peerDependencies: { react }` 的 `@tabler/icons-react`。`@iconify-json/tabler` 是零依赖的纯 JSON 数据包（MIT，磁盘约 5 MB），读取一次即可 O(1) 按名查表，且提供官方 `aliases` 与版本信息。
2. **开发者检索成本低：** 插件作者可直接按 Iconify / Tabler 标准名称填写（例如 `radar`、`database`、`arrows-exchange`、`headset`、`box`），与社区通用检索方式一致。
3. **剥离写死描边宽度：** `@iconify-json/tabler` 的 `body` 中带有 `stroke-width="2"`，编译期解析为结构化字形时统一剥离，由 Shell 渲染器集中控制 `strokeWidth={1.7}`。

### 实测几何边界（基于当前仓内 Tabler 3.62.0 全量扫描）

对本仓已安装的 Tabler 3.62.0 全部 **5,680 个规范 outline 图标**（另含 70 个重导出别名）扫描结果如下：

| 指标                  | 实测值                                                                      |
| --------------------- | --------------------------------------------------------------------------- |
| SVG 元素类型          | **100% 仅包含 `<path>`**（无 `<circle>`/`<rect>`/`<g>`/`<defs>`/`<style>`） |
| 除 `d` 外出现的属性   | 仅 3 项：`fill="currentColor"`、`stroke="none"`、`opacity=".5"`             |
| 平均路径数 / 平均体积 | **4.13 条 path / 201 bytes**（JSON 序列化后）                               |
| 最大路径数 / 最大体积 | **21 条 path / 1,377 bytes**                                                |

这一实测结论意味着传输协议无需支持通用 SVG AST，仅用极窄的白名单 `<path>` 数组即可无损表达全部 Tabler outline 图标。

## 架构与数据流设计

核心原则：**`placement.icon` 在作者面、definition、entry-link 与 CLI 检查中始终保持纯字符串；编译期按插件实际引用的图标名提取紧凑字形，随 `WorkbenchLayout` 顶层去重下发，Shell 仅保留无字典渲染器。**

```mermaid
flowchart TD
    A["plugin workbench.ts (placement.icon = 'radar')"] --> B["@pluxel/rolldown lowering: 查 @iconify-json/tabler outline"]
    B --> C["编译后 definition 携带去重字形表 (compiledIcons['radar'], ~200B)"]
    C --> D["WorkbenchRegistry.layoutDto(): 聚合当前布局引用的 layout.icons"]
    D --> E["@pluxel/workbench/client: 校验预算与 path 属性白名单"]
    E --> F["Shell WorkbenchEntryIcon: 渲染原生 svg path, 缺省回落 IconApps"]
```

### 1. 紧凑字形结构与安全预算

在 `@pluxel/workbench` 中定义可序列化的有界字形契约：

```ts
export type WorkbenchIconPath = Readonly<{
	d: string
	fill?: 'currentColor'
	stroke?: 'none'
	opacity?: number
}>

export type WorkbenchIconGlyph = Readonly<{
	paths: readonly WorkbenchIconPath[]
}>
```

校验不变量（由编译期与 `client.ts` 共同强制执行）：

- `paths` 非空且长度 `<= 32`（覆盖最大实测值 21 并留余量）；
- 单个字形序列化 UTF-8 字节数 `<= 4096`（覆盖最大实测值 1,377 字节约 3 倍）；
- `d` 非空、长度有界，且仅允许 SVG path 字符集 `/^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/`；
- 仅允许白名单可选属性：`fill === 'currentColor'`、`stroke === 'none'`、`opacity` 为有限数且位于 `(0, 1]`；
- 整份 `WorkbenchLayout.icons` 键集合必须为当前 `entries` 中实际引用的 `placement.icon` / `group.icon` 的子集，拒绝无关冗余键。

### 2. 编译期 lowering 与载体归属

**为什么将字形附着在编译后的 `workbench.define(...)` 定义上，而非仅放进 MF2/Content 制品清单：**

- `Attachment.place(placement)` 的消费方插件可能既没有自己的 MF2 producer，也没有 Content 制品，但同样需要声明 `placement.icon`；
- 任何发布 Workbench 入口的插件必定经过 `workbench.define(...)`，且在 `vp pack`、应用 `standalone` / `modules` 构建与 `@pluxel/host-vite` 开发构建中均经过 `@pluxel/rolldown` 管线（`packages/rolldown/src/tsdown/pipeline.ts`）；
- 预编译的外部 npm 插件包直接在自身编译产物内携带用到的 ~200B 字形，既不要求生产 Host（含 Cloudflare / 浏览器 Host）携带 5 MB 的 `@iconify-json/tabler`，也天然兼容“插件用新版 Tabler 编译、宿主运行旧版 Shell”的跨版本场景。

具体 lowering 流程：

1. `@pluxel/rolldown` 复用 [semantic-lowering.ts](../../packages/rolldown/src/workbench/semantic-lowering.ts) 已有的静态 `workbench.define(...)` 求值能力，收集该定义内全部入口（`view`、`stateView`、`content`、`attachment-placement`）的 `placement.icon` 以及 `tab.group.icon` / `route.navigation.group.icon`（涵盖经辅助模块组合的静态声明）。
2. 在 `@iconify-json/tabler` 离线索引中校验每个图标名：
   - 不存在、拼写错误或误用 `-filled` 变体时，直接在编译期与 `pluxel lint` 失败并指向源码位置、给出相近候选名，符合 [工程不变量](../DESIGN_PRINCIPLES.md#首要目标契约可读行为可观测修复可审查)。
   - 合法名称提取为 `WorkbenchIconGlyph`。
3. 通过内部 lowering 通道（例如 `@pluxel/workbench/internal` 暴露的内部关联函数或 `define()` 内部字段，对公开作者面透明）将该定义用到的去重字形映射附着到编译后的 `WorkbenchDefinition` 实例上。
4. `semantic-lowering.ts` 生成的浏览器侧 projection 保持 `placement.icon` 为纯字符串，不引入任何额外投影噪声。

### 3. 运行时聚合、传输与客户端校验

1. **`parseWorkbenchPlacement` 轻量化（`packages/workbench/src/workbench/entry-options.ts`）：**
   - 去掉 17 项固定 `WORKBENCH_ICONS` 运行时白名单；
   - 运行时仅校验规范图标名格式（`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`，非空、上限 64 字符、排除 `-filled` 后缀）。这样 `@pluxel/workbench` 核心包与浏览器 client 都不引入图标字典，单元测试调用 `parseWorkbenchPlacement` 也保持零依赖。
2. **`WorkbenchLayout` 协议扩展（`packages/workbench/src/workbench/client-protocol.ts`）：**
   - 在 `WorkbenchLayout` 顶层新增可选字段 `icons?: Readonly<Record<string, WorkbenchIconGlyph>>`；
   - `WorkbenchPlacement`、`WorkbenchEntryLink`、`ResolvedEntryLink` 的 `icon` 字段仍为纯字符串，所有读取 `placement.icon` 的上层代码、测试断言与 CLI 检查零破坏。
3. **`WorkbenchRegistry.layoutDto()` 聚合（`packages/workbench/src/services/workbench/WorkbenchRegistry.ts`）：**
   - 在构建全局或单目标 `WorkbenchLayout` 时，遍历输出 `entries` 收集所有出现的 `icon` 名称，按 entry 确定性顺序从各自 publication 附着的 lowered 字形表中取值并去重；
   - 多个入口共用同一图标名时，整份快照仅传输一份 ~200B 字形；没有任何已解析字形时省略 `icons` 字段。
4. **客户端严格校验（`packages/workbench/src/workbench/client.ts`）：**
   - `parseWorkbenchLayout` 放行顶层 `icons` 键，逐项核对 `WorkbenchIconGlyph` 预算、属性白名单与字符集；遇到非法字形直接拒绝（与 Content AST 客户端复核一致）。

### 4. Shell 渲染器替换

- [WorkbenchEntryIcon.tsx](../../packages/workbench/shell/src/app/workbench/WorkbenchEntryIcon.tsx) 删除 17 项 `@tabler/icons-react` 静态映射表，仅保留 fallback `IconApps`。
- Shell 顶层通过轻量 Context 提供当前 `snapshot.layout?.icons`。
- `WorkbenchEntryIcon` 按字符串查找 `glyph`：
  - 命中时用 React 原生 `<svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>` 逐条渲染 `<path>`（零 `dangerouslySetInnerHTML`）；
  - 未提供 `icon` 或未命中 `glyph`（例如未经 lowering 的测试夹具）时回退至 `IconApps`。
- `ActivityRail` 中插件已停止（`unavailable && !resolved.icon`）的 `IconPlugConnectedX` 逻辑保持不变；插件已运行但 MF2 producer 处于 `building` / `failed` 时，由于字形来自 lowered 定义而非 MF2，侧栏仍 0ms 显示正确图标叠加不可用提示点。

## 备选方案对比

| 方案                              | 放弃原因                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 扩充固定枚举至 60–80 项           | 仍需上游人工裁决收不收某个语义/品牌；插件生态增长后依然面临频繁提 PR 加图标的维护税                         |
| 允许插件直接传任意 `<svg>` 或路径 | 破坏壳层视觉一致性（线宽、重心、实心/空心割裂）；raw SVG 还会带来硬编码色暗色隐身及全局 `<style>`/`id` 冲突 |
| 下游 Vite 插件裁剪 Shell 图标表   | Workbench Shell 是预打包静态产物且需兼容外部预编译插件包，Shell 构建期无法获知下游插件集合                  |
| 宿主运行时直接加载 5 MB 图标 JSON | 不利于精简生产镜像及 Cloudflare / 浏览器等平台中立 Host，且存在插件与宿主 Tabler 版本错配风险               |
| Icon Font / 外网 Iconify CDN      | 字体体积大无法按插件裁剪且易闪豆腐块；外网 CDN 违反自托管/内网离线可用要求                                  |

## 影响范围与分阶段实施

改动收口在 3 个包与对应测试/文档内，无需变更 MF2 ABI 或 `capnweb` 准入契约：

| 阶段 | 负责包 / 路径                                                                                                         | 主要工作                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1    | `@pluxel/rolldown`                                                                                                    | 添加 `@iconify-json/tabler` 依赖，封装 outline-only 索引加载、规范名校验、相近名诊断与 `WorkbenchIconGlyph` 提取        |
| 2    | `@pluxel/workbench`（`entry-options.ts`、`definition.ts`、`client-protocol.ts`、`client.ts`、`WorkbenchRegistry.ts`） | 放宽运行时图标名语法校验、新增 `WorkbenchIconGlyph` 校验与内部字形附着通道、`layoutDto` 聚合 `layout.icons`             |
| 3    | `@pluxel/rolldown`（`semantic-lowering.ts`、`compiler/`、`tsdown/pipeline.ts`、`source-lint.ts`）                     | 在编译 lowering 与 `pluxel lint` 中校验静态 `placement.icon` / `group.icon` 并注入定义级去重字形映射                    |
| 4    | `packages/workbench/shell`（`WorkbenchEntryIcon.tsx` 及 layout Context 接线）                                         | 移除 17 项写死映射，改为从 `layout.icons` 渲染原生 `<svg><path>` 并保留 `IconApps` 回退                                 |
| 5    | 测试、类型与文档（`docs/workbench/`、`engineering/WORKBENCH.md`、`engineering/FRONTEND.md`）                          | 补充编译期错误/跨模块 helper/Content-only/Attachment-placement/客户端预算拒绝测试；同步公开与工程文档并清理下游占位图标 |

## 已确认决策与实测结论

1. **TypeScript 类型提示形态与耗时基准：** 基于 `@iconify-json/tabler@1.2.56`（Tabler Icons 3.65.0）生成 5,738 项纯类型 `WorkbenchIcon` 字符串字面量联合（`packages/workbench/src/workbench/icon-names.ts`，零运行时字节，由 `scripts/sync-workbench-icons.mjs` 维护并由测试防漂移）。实测 50 个消费点下 `tsrs` 7.1 中位数 172.3ms（基线 157.9ms，+14.4ms），`tsc` 270.5ms（基线 275.6ms），开销可忽略且提供完整 IDE 补全与即时拼写报错，采用精确联合类型。
2. **Tabler 官方别名与 `<defs>/<use>` 处理口径：** 严格遵循“权威输入唯一”原则，编译期、`pluxel lint` 与类型均拒绝 199 个 Tabler 官方别名并直接提示对应规范名（例如 `2fa` → `auth-2fa`、`123` → `number-123`）；同时过滤 50 个上游 `hidden` 废弃项与全部 `-filled` 变体。`@iconify-json/tabler` 中 SVGO 产出的 3 个 `<defs><path id="..."/>` + `<use href="#..."/>` 图标（`brand-livewire`、`brand-mailgun`、`file-isr`）在编译期展开为纯 `<path>` 列表，全量 5,738 个规范 outline 图标均通过严格客户端 `parseWorkbenchIconGlyph` 校验（最大路径数 7 <= 32，最大单路径 947B << 4096B）。
3. **全路径 lowering 与内部通道边界：** 新增零平台依赖、零 Node/Services/React 依赖的 `@pluxel/workbench/internal/toolchain`（`__attachWorkbenchIcons`）入口，与 `@pluxel/core/toolchain` 对齐，保持插件在 Node、Cloudflare 与浏览器 Host 中目标中立且关闭 Workbench 时零服务开销。`workbenchIconsPlugin` 同时挂载于 `tsdown/pipeline.ts` 与 `vite/pluxel.ts`，统一覆盖 `vp pack`、`standalone`、`modules`、`@pluxel/host-vite` 与 `definePluxelVitestConfig`；`pluxel lint`（插件包与应用包）同步复用同一静态分析器；未经 lowering 的纯 Node 单测安全省略 `layout.icons` 并在 Shell 回退 `IconApps`。
4. **壳层消费范围与零客制化约束：** 协议层移除 `viewBox` 字段，严格锁定 `WorkbenchIconGlyph = { paths }` 与 24×24 Tabler outline 渲染，不开放任何自定义 `viewBox` 或非 Tabler 图标入口。同时已完整接入全部壳层消费点：`ActivityRail`、`PinnedApplications`、`HomeIntro`、`RightPane`（标签页与路由快捷入口）、`WorkspaceNavigation`（`/apps` 目录、分组头 `group.icon`、命令面板入口与扩展面板）、`PluginPanelDirectory`、`LeftPanelHeader` 以及 `tabPresentation`（插件路由、标签与面板文档头）。
