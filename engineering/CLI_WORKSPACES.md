# CLI、模板与源码工作区

CLI 拥有命令加载、项目生成、跨仓库 source overlay 和开发资源。编译归 [Toolchain](TOOLCHAIN.md)，包政策归 [Governance](GOVERNANCE.md)，脚本客户端/终端归 [Agent Workflow](AGENT_WORKFLOW.md)。

## CLI 与 scaffold 所有权

CLI 是静态目录和交互 adapter。可选领域工具从启动 cwd 的依赖图解析官方 owner、验证 optional peer 后 lazy import public subpath；`--root` 是领域输入，不改变解析基准。help/version/completion 不扫描依赖或加载领域主体。owner 保持 external，缺包、版本、subpath、加载失败分开诊断，最后保留 cause。agent 命令从必需直接依赖的 SDK internal/cli 挂载。配置预检调用 SDK 根入口，带应用的校验按显式 `root` 解析该项目的 Host。

`lint` 的包边界由所选根拥有，使用该根安装的 Rolldown。在执行 CLI 自己的框架源码工作区中，根任务委托 CLI 包已声明的开发依赖。

全局发行 launcher 委托最近直接声明 CLI 的项目 executable；Git CLI 固定自身 checkout，已绑定 workspace 拒绝不同 checkout。source 命令在委托前运行，以便建立含本地 CLI 的 overlay。依赖查找止于最近 Git/workspace/lockfile，声明但安装不全则失败；package scripts/CI 固定本地 CLI。

Git launcher 加载 dist 前核对 src/bin/scripts/manifest/构建配置内容指纹，构建成功才写 fingerprint；mtime、缓存恢复和 checkout 搬移不改变判定。已绑定应用的 `source commit` 可在加载 CLI 前持来源锁恢复或编译自己的 CLI。其他入口在缺失或过期时提示重建。npm launcher 无源码指纹。仓库 pluxel/dev scripts 直接运行 launcher，显式 compile，避免在线操作恢复制品触发 HMR。

`@pluxel/create` 将固定模板写入临时目录，再原子移到空目标目录。发布包包含 Node ESM 命令和模板文件。模板直接声明示例插件的必需和可选依赖角色。安装测试先验收刚生成的项目，再分别验证 catalog 编辑和显式清单修复。

CLI 构建从 `docs/` 和 `pluxel-development` skill 打包开发资源，`setup` 在应用内建立忽略提交的资源入口。

new 流程为 source→acquire→validate→answers→byte plan→materialize→可选 install。bare name 仅 bundled plugin，local source 必须显式路径；`pluxel-template.jsonc` 只含 identity/包管理器/prompts，只有 .tpl 支持固定插值，其他按 bytes 复制。拒绝任意执行、循环和 symlink。

byte plan 在写前固定最终 bytes，并验证 UTF-8/token/path/portable collision/目标。materializer 不重读模板；force 仅覆盖已确认文件，以 temp+rename 写入，目录整体不回滚。bundled 默认 vp install，local 需 `--install`；Vite+ 选择包管理器，模板约束或 `--pm` 通过原生 `VP_PACKAGE_MANAGER` 传入，相同种类保留完整版本声明。

starter 的 Host package 拥有唯一 Vite/app/build，Web package 只含浏览器。README/AGENTS/安装/完成提示遵循[统一命令](../docs/development/workspace-toolchain.md#统一命令入口)：Vite+ 执行、任务缓存与提交钩子（`.vite-hooks` + `staged`），Pitchfork 进程/日志/端口/反代，mise 安装/pin。create packed smoke 覆盖完整 workspace/Vite/distribution，CLI packed smoke 覆盖独立 Plugin，各验证真实产物。

应用与独立插件的模板打包只收录项目维护的 `.vite-hooks/pre-commit`。本机生成的 `.vite-hooks/_/` 和源码接入写入的 `commit-msg` 属于目标 checkout。生成项目的 CI 直接运行工作区验收，无需安装提交钩子。

[`source install` 的 Git 钩子](../packages/cli/src/source/git-hooks.ts)区分两个作用域。`core.hooksPath` 对整个 Git 仓库生效，只有仓库根项目可以自动启用 Vite+，且要保留已有的本地钩子。归档检查按项目相对路径读取暂存区，嵌套项目也能独立校验。[回归测试](../packages/cli/tests/source-git-hooks.test.ts)

### 项目开发目录映射（`pluxel.dev`）

`package.json` 的 `pluxel.dev` 仅声明相对 Vite 根目录：单应用直接写字符串 `"host/web"`，多应用写扁平映射 `{ default?: string, <name>: string }`，路径须在声明包目录内真实存在。多应用选择顺序是显式 `--profile` → `default` → 唯一条目；`default` 为保留字段，须引用已有名称；单字符串声明拒绝 `--profile`。

CLI 不提供服务启动包装器，也不注入进程归属环境变量；开发服务由 `package.json` scripts 或外部进程管理器（如 `pitchfork.toml`）直接运行 Vite。控制台实例仅捕获 canonical Vite `root`，同 root 多实例通过 `--instance` 显式选择。

省略 `--root` 或显式传 `--profile` 时，向上查找最近 `pluxel.dev` 并止于最近 Git/pnpm workspace；仅传 `--root` 时该目录为权威目标（仅检查该目录自身的 `package.json` 是否声明 `pluxel.dev`，不被祖先声明覆盖）。无配置时默认取最近 package root，显式 `--root` 取该目录；此时 `--profile` 失败。`pluxel agent` 通过 `<root>/.pluxel/dev-console/` 实例描述与握手定位本地目标，CLI 不耦合任何外部进程管理器。

`show-dev-status` 给出所有匹配实例及其状态。create 声明 `"pluxel": { "dev": "host/web" }`；`vp run dev` 直接运行 `pitchfork start app`，`vp run dev:local` 直接前台运行 `vp run @example/host#dev:server`。

Vite presenter 拥有控制台 URL，runtime environment 解析公开 origin（`PLUXEL_PUBLIC_ORIGIN` > `PITCHFORK_URL`）。外部进程管理器直接启动 Vite 并通过标准环境变量传递 `HOST`/`PORT`/`PITCHFORK_URL`。细节见[项目入口](../docs/development/dev-console.md#项目入口与启动方式)。`agent run-script`、统一 receipt/输出/退出码归 [Agent Workflow](AGENT_WORKFLOW.md#运行身份失败和预算)，材料 module/exportName 与快照归 [Plugin Control](PLUGIN_CONTROL.md#同步与脚本输入)。

## Independent source workspaces

应用的 `pluxel.sources.jsonc` 声明 Git 仓库身份，首次安装从运行 CLI 的核心 checkout 和机器注册表选择来源。成功接入后，应用自己的 `.pluxel/development.json` 保存实际采用的 worktree。显式 `source install --checkout` 在仓库身份一致时更新该应用的绑定。仅修改注册表不会改变已有绑定。核心切换从新 checkout 的 CLI 发起。

`src/source/plan.ts` 按消费成员的普通、开发、可选依赖和实际提供的 peer 选择包，递归沿上游安装依赖展开。build 和 commit 共用该图，所选包的源码 Git 根与执行构建的 pnpm workspace 可分别属于子模块和主仓。doctor 从实际消费成员解析物理包路径，并核对配置的 singleton。

应用提交可在安装前独立运行的 pnpm hook。机器映射和稳定的软链接代理由 `source install` 在各自的 `.pluxel/` 管理。应用根开发锁与各来源锁独立，切换 worktree 仍使用同一组代理路径。旧版生成的应用 hook 由安装命令迁移，已有自定义 hook 时按诊断组合。已构建的上游 CLI 提供首次接入入口，后续使用项目自己的 CLI。`source build --package <name>` 可只构建某个目标。

source install/build/commit 按 canonical checkout 路径排序锁住整个来源图，共享 provider 串行、独立图可并行。install 持同锁调用内部 build，失败也等待各层已启动操作 settle 后释放；install marker 仅表示未完成。坏锁/无活持有者不自动接管，防止仍在写的子进程失去所有权。操作者显式处理。直接上游 vp/verify 和 source 返回后的 consumer task 不在锁内。

执行层级来自 package/nested source edges，同层独立 checkout 并行。优先交精确目标给 provider 的 Vite+ graph/cache；force 才 `--no-cache`。上游根可通过 `package.json` 的 `pluxel.sourceBuildTask` 声明 Vite+ 聚合任务。CLI 以 `PLUXEL_SOURCE_BUILD_TARGETS` 传入选中包名的 JSON 数组。本仓的 `source:compile` 对选中包声明显式任务边，共享前置任务执行一次。其他 Vite+ 上游用各自的本地 `vp run package#build`，其他包管理工作区用 pnpm recursive filter。子进程移除继承 `COREPACK_ROOT`，并把 `PNPM_CONFIG_WORKSPACE_DIR` 设为自身根，保留各仓精确 pnpm 和 catalog。

source 不改变 workspace membership/release。单仓 workspace 命令只写 pnpm-workspace patterns，单包无文件时仅 root，添加成员前创建 workspace 文件。发现按正向 glob 固定前缀裁无关树，简单路径模式只遍历到可能匹配的深度，递归和复合模式由 picomatch 判定。坏 manifest 或读目录失败中止，scan 候选仍需显式加入。doctor 在同一次检查中复用消费成员列表核对依赖与共享 peer。runtime 动态来源只发布 file entry，和开发 package overlay 分属两条生命周期。

### 提交与归档安装

`src/source/commit.ts` 读取应用 Git index，调用原 checkout 的构建任务和 pnpm pack。Vite+ 决定哪些任务需要执行。可验证的包按实际打包文件清单和内容复用归档，具有自定义打包行为的包重新打包。清单记录归档摘要、源码和构建仓库的提交以及工作树状态。独立插件仓可与所属构建 workspace 分别追溯。

`src/source/archive.ts` 在隔离的暂存输入上用应用的 pnpm 生成 CI 锁，对照开发锁检查共有的第三方依赖版本及 integrity。仅将核验后的清单、锁和归档增删写回应用。根开发锁继续指向本机稳定代理。普通提交照常走用户的 Git 钩子，`source install` 配置的 commit-msg 检查在 pre-commit 完成后校验最终 index。失败保留暂存内容供检查和重试。

`bin/source-pnpmfile.cjs` 是 pnpm 安装前可直接运行的入口。作业显式设置 `PLUXEL_SOURCE_MODE=archive` 后，它核对提交的输入与文件并选择归档锁。冻结安装后的 doctor 检查实际消费包、项目 CLI 和 singleton。公开操作见[源码工作区](../docs/development/source-workspaces.md)。

## 实现与验证

实现位于 [`packages/cli/src/`](../packages/cli/src/)，starter 位于 [`packages/create/`](../packages/create/)。CLI tests 覆盖无副作用帮助、owner/version、byte plan、overlay；packed smoke 分别走真实 create workspace 与 CLI Plugin。

source 场景覆盖独立 lockfile/packageManager、checkout 移动、collision/cycle、无本地 CLI 首次安装、精确 bootstrap 和空构建闭包。manifest/exports 由各包 build 生成。

## 开发资源接入

脚手架 AGENTS 只保存项目位置和定向测试。setup 维护唯一一对标记内的上游指引，doctor 检查缺失或过期的段落；标记重复或失配时先由作者消除歧义。

CLI workspace/setup.ts 拥有资源来源、`.pluxel/development.json` 状态、docs/skill 链接、精确 ignore 和 AGENTS marker。Git source install 安装前预检占用/来源，安装构建后物化；workspace setup 可独立修复，npm 用相同入口。原文件/未知链接冲突显式失败，不自动移除 Git 跟踪。

source doctor 检查 overlay+资源，workspace doctor 检查资源+治理。发行包以 setup 状态记录的目录核对资源链接，并验证调用 CLI 的版本；pnpm 的同版本 peer 安装副本可以共用这份绑定。Host-vite 在 configureServer 开始为已声明 CLI 或有 source/setup 状态的 workspace 调项目 CLI doctor；临时独立 fixture 不自动接入，生产不加载。开发脚本顺序为 doctor→cache build→Vite。

Host-vite 沿 root 父链到项目边界，取最近显式 source/setup 根；无显式根则用声明触发的项目边界。成员声明只决定最近安装 owner，不能改变 workspace root。安装查找不跨 Git/workspace/lockfile，定位到目标项目安装的 `@pluxel/cli` 后通过其 `./internal/doctor` 入口在进程内执行相同的 launcher 预检（Git 指纹、archive CLI 归属）与 doctor 校验，显式子根错误交 CLI 原样诊断。Host-vite 只定位输入与入口，资源、YAML、成员规则由唯一 doctor 验证。

docs 从当前 owning checkout（Git）或 dist/resources（npm）读取，拒绝路径逃逸；离线 setup 不联网，升级后重新 setup。用法见[源码工作区](../docs/development/source-workspaces.md)。

## 外部依赖政策

根 pnpm-workspace 拥有安装范围；CLI workspace/dependencies.ts 读取、报告并调内联 pncat/sync plan/apply，不复制 writer。Git 读 owning checkout，npm 读构建的 dependency-policy.json。peer catalog 不作安装版本政策，其他同名冲突拒绝。

workspace sync 显式写，check/doctor 只读。pncat 从同一份 YAML 读取成员规则与 catalog，计划直接保留参与分析的成员列表与文件原文。apply 在首次异步操作前消费计划，写入前重新核对成员、文件和配置，变化时拒绝写入。source install 在锁内检查依赖政策，偏差由相应 workspace 的显式 sync 处理。一致性检查在保持 npm alias 相同的条件下，接受目标策略的语义子集范围（例如 `7.1.2` 或 `^7.1.3` 满足 `^7.1.2`），也接受在 `pnpm-lock.yaml` 中声明未过期且实际解析版本满足策略的 catalog 条目（例如 `^7.0.2` 实际锁定 `7.0.2` 满足 `7.0.2`）；缺失、过期或解析偏离策略时仍阻断。只更新已有 catalog 版本，裸声明迁移归 pncat；peer-only catalog 保留，共享 peer 引用变更报冲突，不暗改 manifest。CLI fingerprint/build inputs 包括权威 catalog 和 pncat 源码。

若同一种清单错误反复需要人工修复，先用实际样本确认 inventory 或编译结果能给出正确值，再扩展显式维护工具。预览列出字段、原值、期望值、依据和冲突。写入前复核文件快照，完成后重查并报告部分失败。安装树无法确定作者期望的 peer 角色或范围，这些字段继续由作者决定。

pluxel pncat 在 launcher 来源校验后委托内联 CAC parser，临时恢复 upstream argv；原生命令保持 writer/选项/输出，embedding context 只给 init import 和提示。`@pluxel/cli/pncat` 发布 runtime/自包含声明，根声明构建覆盖 CLI/vendor 两处源码，产物不写 vendor。packed CLI 不需另装 pncat/源码。回归验证 sync 不改 `package.json` bytes，覆盖 migrate→sync、peer 冲突及 Git/npm 来源。

### 工作区任务图

根 `vite.config.ts` 按工作区成员聚合任务。包的 `vite.config.ts` 声明命令、依赖、输入和输出，`scripts/vite-tasks.ts` 提供共用默认值。发布依赖允许成环，构建前置通过 `package#compile` 显式声明。

CI 从同一个原生包清单生成任务选择与 typed lint 排除项。聚合构建完成后检查源码目录的声明污染。mise 配置、共用任务策略和延迟加载的 pack 配置都是缓存输入。应用用 `lazyPlugins` 避免任务发现启动服务或要求预先构建。命令见[工作区工具链](../docs/development/workspace-toolchain.md#github-actions-ci-配置)，缓存边界见[工程测试](TESTING.md#ci-scheduling-and-cache)。
