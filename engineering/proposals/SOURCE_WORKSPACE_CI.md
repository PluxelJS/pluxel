# Git 源码工作区重构与 CI 快照

开发应用或独立插件时，Pluxel 包应解析到开发机绑定的真实 Git worktree。重跑某个应用提交的 CI 时，Pluxel 包应解析到该提交保存的归档。同一份包归属和依赖图服务于两种安装。本文是拟议契约。现行用法见[源码工作区](../../docs/development/source-workspaces.md)。

`Enterprise-Performance-Evaluation-DB` 将归档与清单提交在 `vendor/pluxel/`，冻结脚本同时改写根 `pnpm-workspace.yaml` 的覆盖。标准布局拟采用 **`.ci/pluxel-snapshot/`**，其中提交清单、归档和 CI 锁，pnpm 生成的 `node_modules/` 继续忽略。源码仓库放在开发者选择的目录，机器绑定和软链接仍位于忽略提交的 `.pluxel/`。

## 应用的 Forgejo workflow

应用提交第一份快照后，下面的 `.forgejo/workflows/ci.yml` 就能表达一次完整的验证。示例假设对应标签的 Linux runner 已装 mise。拟议的 `PLUXEL_SOURCE_MODE: snapshot` 只写在需要消费快照的 job 上。

```yaml
name: CI
on: [push, pull_request]

jobs:
  verify:
    runs-on: ubuntu-latest
    env:
      PLUXEL_SOURCE_MODE: snapshot
    steps:
      - name: 检出应用提交
        uses: https://data.forgejo.org/actions/checkout@v7
      - name: 安装项目固定版本的工具
        run: |
          mise install
          mise bin-paths >> "$FORGEJO_PATH"
      - name: 用提交的 Pluxel 快照安装依赖
        run: vp install --frozen-lockfile
      - name: 核验已安装的 Pluxel 包和 CLI
        run: vp exec pluxel source snapshot verify
      - name: 准备工作区文档和开发资源
        run: vp run setup
      - name: 检查、测试和构建应用
        run: vp run verify
```

mise 按 `mise.toml` 安装工具。第二行仅将工具目录加入 Forgejo 后续步骤的 PATH。已预置对应版本且 PATH 就绪的 runner 可省略整个工具安装步骤。要完全断网运行，runner 还需预置 checkout action、Vite+ 实际选用的工具和第三方依赖。 [Forgejo workflow 与 PATH](https://forgejo.org/docs/latest/user/actions/reference/) · [mise bin-paths](https://mise.jdx.dev/cli/bin-paths.html) · [工作区工具分工](../../docs/development/workspace-toolchain.md#统一命令入口)

**安装**由应用提交的根 `.pnpmfile.cjs` 接入。即使还没有 `node_modules`，hook 也能用 Node 内置模块读取模式。在快照模式下，它先检查本机 Git 接线冲突，核对应用的依赖输入、清单所记 CI 锁及各归档的摘要，然后将锁目录设为 `.ci/pluxel-snapshot/`，将受管包覆盖为清单里的 `file:` 归档。锁或归档缺失、摘要不符、模式拼错都要让这一步非零退出，包括已有 pnpm store 和安装树时。 [pnpm 的配置 hook](https://pnpm.io/pnpmfile)

**安装后的核验**独立显示在作业日志中。`vp exec` 从项目安装调用拟议的 `pluxel source snapshot verify`。CLI 的 launcher 在分派前先比对自身真实路径与应用从锁中应采用的直接 CLI 实例。核验再从各消费成员解析实际包，打印版本、上游 commit 与清单摘要。失败只需查这个步骤中的包名、预期来源和实际路径。 [现有 CLI launcher](../../packages/cli/bin/pluxel.mjs)

`setup` 使用已安装 CLI 内的文档和 skill。`verify` 运行项目已有的检查、测试和构建。Git 模式 starter 接入时把原有 hk、Pitchfork 配置校验保留在项目检查任务中。如果 Docker 的构建阶段自行安装，构建上下文带上 hook、快照和应用安装输入，在该构建阶段设置相同的来源变量，依次运行冻结安装、快照核验与项目的 `vp run build`。 [starter 的项目任务](../../packages/create/template/vite.config.ts) · [既有 CI 检查](../../packages/create/template/.github/workflows/ci.yml)

## 原有 source 要改什么

### 让每个应用绑定自己的 worktree

机器注册表按仓库保存一个目录，Git CLI 自身的 checkout 优先于同仓库的注册项。应用现有安装状态只记 CLI 的来源。重新注册其他上游后，计划列出的路径可能已经和应用实际加载的不同。 [注册表](../../packages/cli/src/source/registry.ts) · [应用绑定](../../packages/cli/src/workspace/setup.ts)

保留 `source register/list/unregister` 管理本机可发现的目录。首次由上游 Git CLI 执行 `source install --root <app>`，把应用采用的每个仓库身份和 worktree 真实路径记入本机绑定。`pluxel source` 展示候选、采用路径和理由。往后的安装、构建和生成快照均读该绑定。需要切换时，拟给 `source install` 增加 `--checkout <path>`，只更换目标应用的这一个来源，并输出新旧路径。更换 Pluxel 核心时从新 checkout 的 CLI 发起。两个应用若需要给同一个上游目录接入不同依赖，报出冲突路径，使用独立 worktree 后再安装。

### 区分包的 Git 来源与构建工作区

当前注册可凭 `package.json` 和声明的仓库 URL 接受目录，计划按扫描包的 workspace 归属来源。本仓的 `plugins/` 说明了两者的区别。官方插件代码提交到插件子仓，依赖安装与构建在主仓进行。 [注册命令](../../packages/cli/src/commands/source.ts) · [插件维护方式](../../plugins/README.md#开发与发布)

从所选包目录用 Git 识别真实 worktree、仓库身份及包相对路径，同时保留负责安装和构建的 pnpm workspace。普通 clone、Git worktree 和上游已有的 submodule 均可作为来源。生成官方插件快照时应能分别查到插件仓和构建主仓的 commit。应用侧提交打好的归档。

### 让联调与打包选中同一组依赖

现有源码计划遍历所有 peer。例如 `@pluxel/rolldown` 可选的 `@pluxel/workbench`，可能仅因 checkout 中存在这个包就被引入。现有发布逻辑已经区分 optional peer。源码计划还会在上游安装前检查 singleton 的物理路径，干净 clone 可能因此无法列出计划。 [依赖选择](../../packages/cli/src/source/workspace.ts) · [计算计划](../../packages/cli/src/source/plan.ts) · [发布闭包](../../scripts/repository-packages.mjs)

`source install`、`source build` 和拟议的 `source snapshot update` 共用包归属与依赖图。从应用各 workspace 成员的依赖起步，包含测试、构建需要的 devDependencies，递归纳入 dependencies、optionalDependencies 和必要 peer。可选 peer 只在消费图实际提供时纳入。上游的开发依赖由它自己的 workspace 安装。先用 manifest 排出安装次序，上游装好后再核对 singleton 是否解析到同一物理实例。必需源码包无法归档时，生成快照失败并指出引入它的依赖。

### 收紧安装的写入范围

今天的 `source install` 会先同步应用和各上游的 catalog，即使传 `--frozen-lockfile` 也可能编辑它们。上游所需覆盖变成空集合时，又会跳过旧映射的清理。 [安装与覆盖](../../packages/cli/src/source/execution.ts) · [catalog 同步](../../packages/cli/src/workspace/dependencies.ts)

各仓继续用自己的 `packageManager` 和锁文件。安装按完整的目标集合更新 CLI 管理的软链接和映射，空集合也要清理。catalog 偏差给出所属文件和 `pluxel workspace sync --root <owner>`，由维护者显式修订。沿用现有目录锁、分层安装、构建任务与失败标记，实际安装通过核验后再将绑定标为可用。

### 让 doctor 检查应用真正加载的包

现有诊断测试只生成 hook 和软链接代理，就能通过对来源映射的检查，消费端还没有安装依赖。Vite 也会因为发现 `pluxel.sources.jsonc` 而调用需要 Git CLI 的 `source doctor`。 [诊断用例](../../packages/cli/tests/source-workspace.test.ts) · [Vite 预检](../../packages/host-vite/src/workspace-setup.ts)

`source doctor` 从实际消费成员检查包、项目 CLI 和 singleton 的解析，输出期望 worktree 和实际路径。需要更新构建产物时仍用 `source build --package <name>`。CLI 启动、workspace setup/doctor 和 Vite 按已经采用的来源执行检查。开发时从 checkout 加载代码与开发资源，CI 则核验归档安装并使用打包 CLI 内的文档和 skill。

## 从本地开发到提交

首次接入由拥有上游 checkout 的 Git CLI 执行 `source install --root <app>`。受管 pnpm hook、来源声明和 hk 配置随应用提交。每个开发 clone 首次绑定时一并启用本仓 hk 提交钩子，报告所选 worktree 和钩子状态，保留已有的自定义 hook。独立插件仓在自己的根接入。同一应用工作区内的插件共用负责运行 CI 的根，插件成员各自无需维护快照。 [仓库的 hk 入口](../../packages/create/template/hk.pkl) · [starter 接入指南](../../packages/create/template/README.md)

| 操作                                                                | 实际采用的来源                                                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 本地 `pnpm install` 或 `vp install`                                 | 忽略提交的 `.pluxel/` 绑定及稳定软链接，使用根 `pnpm-lock.yaml`。开发、测试、构建和 CLI 继续加载该 worktree。  |
| 未绑定的新 clone 直接运行普通安装                                   | 指出缺失的 Git 绑定和上游的 `source install --root <app>` 命令。仅设置 `CI=true`、磁盘上已有快照都不切换来源。 |
| 干净 checkout 显式设置 `PLUXEL_SOURCE_MODE=snapshot` 后运行冻结安装 | 只采用 `.ci/pluxel-snapshot/` 中的归档和 CI 锁。若仍有活动的本机 Git 接线则在安装前退出。                      |

### 一次普通提交带上所需快照

1. 开发者正常 `git add` 自己准备提交的文件，然后 `git commit`。接入 Git 模式的应用在已有暂存检查完成后，由 pre-commit 最后执行 `pluxel source snapshot update --for-commit`。这个步骤仅在提交时运行。它按**本次 Git index 的应用依赖输入**和绑定的上游工作树核对快照。即使只暂存业务代码，也会检查上游，因而能发现版本号相同但内容已变的包。
2. 输入及现存归档均匹配时，复用快照。需要更新时，在临时目录构建、打包并生成 CI 锁。校验成功后输出新旧 commit、增删包和摘要。更新器从当前 index 里的旧清单和新清单取受管路径的并集，连同清单和 CI 锁，使用 `git --literal-pathspecs add -A -- <受管路径…>` 一次暂存新增、替换和删除。只用 hk 的输出 glob 会漏掉旧归档的删除。保留 hk 对未暂存改动的暂存与恢复策略，目录内未知的未跟踪文件和部分暂存文件里的其他编辑不进入提交。上游在打包中发生变化、安装不完整或更新会覆盖既有的暂存修改时，停止并指出冲突路径。 [hk 的暂存与受管输出](https://hk.jdx.dev/configuration.html) · [Git 的路径暂存](https://git-scm.com/docs/git-add)
3. `git push` 发送已经生成的提交。即使开发机此后切换上游分支，重跑旧提交仍采用它自己的快照。只升级框架而没有业务改动时，也可显式运行 `vp exec pluxel source snapshot update`，查看差异后正常提交。手动更新只写快照，`--for-commit` 才会读取 index 并暂存输出。后续 Git 钩子若拒绝提交，HEAD 保持原值。重试时内容已匹配且完整的暂存快照可以直接使用。

CI 独立检查提交里的来源声明、应用依赖输入、归档和锁。跳过本地钩子后提交缺包或与应用不匹配的快照，CI 在安装步骤报错并给出恢复命令。若本机上游已前移，而推送的应用提交及其输入没有变化，远端能验证的仍是该提交记录的版本。快照与提交绑定，这个差异可以在开发机用 `pluxel source` 查看。 [Git 提交与推送钩子的时机](https://git-scm.com/docs/githooks)

### 让开发者和 agent 查到实际来源

生成项目的 README 和 AGENTS 在安装指引旁写明「本地编辑与排查先用 `vp exec pluxel source` 查实际 checkout。`.ci/pluxel-snapshot/` 供 CI 安装」。该命令列出**当前已安装包的 realpath、所属 worktree 和版本**，并单列**HEAD 的 CI 快照版本和摘要**。开发机加载 B、提交仍固定 A 时，两项都能查到。尚未安装时，从上游 CLI 查计划会标示“尚未安装”。workspace 发现成员时不扫描归档目录。按包名定位则从消费成员解析，快照模式也会如实列出已安装包的路径与对应归档。 [现有 source 诊断](../../packages/cli/src/commands/source.ts)

## 快照与版本管理

`source snapshot update` 在上游所属 workspace 复用 `source build` 的任务图，覆盖 `valibot-form` 等非 `@pluxel/` 包。清单记录选包根、各来源的 Git 身份和 commit、每个包的路径、版本及归档摘要。来源含未提交内容时，清单与提交钩子的输出均标注 dirty 和工作树摘要。复用判断覆盖影响产物的输入，包括所用构建配置、锁和工具版本。构建、打包前后复核输入，失败保留上一份可用快照。

在临时目录使用与待提交应用**字节相同的 pnpm hook**、workspace、catalog、补丁和相对 `file:` 依赖生成快照锁。可从上一份 CI 锁初始化，首次可从开发锁的副本初始化，再按归档重新解析并做冻结安装校验。pnpm 的 `pnpmfileChecksum` 来自 hook 内容，用另一份临时 hook 生成的锁不能交给 CI。归档名含内容摘要，同一 semver 的两次构建可区分。清单、归档和 `.ci/pluxel-snapshot/pnpm-lock.yaml` 作为一组发布。生成过程保留应用的根开发锁、软链接、本机绑定及安装树。回退应用提交即可恢复对应快照。

只读的 `source snapshot verify` 核对锁中受管包的 tarball 路径和 integrity，并与实际消费成员解析的包实例和 bin 对应。它无需访问上游或机器注册表。核验每次作业都运行。测试和构建的缓存键包含当前来源模式。本地跟踪绑定 worktree 的构建输入或产物，快照模式使用清单和 CI 锁的摘要。 [starter 任务缓存](../../packages/create/template/scripts/vite-tasks.ts)

## 迁移与实现验收

临时 Git 仓库已验证两处机制。Git 2.56 和 hk 2.11 的一次普通提交可以在读取格式化后的暂存输入后，纳入新增、替换和删除的归档，同时保留业务文件里的未暂存编辑。另一组工作区用探测 CLI 和 pnpm 11.28.10 逐步执行上述 workflow 的 shell 命令。本地 `pnpm install` 仍采用同版本的 B，干净 checkout 的 `vp install --frozen-lockfile`、来源核验和项目任务采用归档 A。已有 store 和安装树时，缺失或损坏的归档、变更的 CI 锁和过期成员输入也在安装步骤被拒绝。完整 CLI、脚手架、远端 runner 和镜像集成仍待以下验收。

- **接入已有应用。** 迁移旧版生成的 `.pnpmfile.cjs` 及相应的 Git 忽略项。遇到自定义 hook 则给出组合方式，保留用户内容。已经手工 vendor 的应用在同一变更中移除根配置对原归档的覆盖，生成走软链接的开发锁和首份 CI 快照，并以新目录替换旧的受管归档。接入时同步 Git 模式 starter、独立插件模板的 README、AGENTS、命令帮助和生成提示。使用发行包的应用沿用原安装方式。 [现有 workspace setup](../../packages/cli/src/workspace/setup.ts) · [workspace doctor](../../packages/cli/src/workspace/governance.ts)
- **验收本地与提交。** 两应用绑定不同 worktree，更换注册项后核对各自 CLI、包 realpath。覆盖 optional peer、singleton、嵌套插件仓和旧链接清理。用真实提交检验仅暂存业务文件也能自动生成和暂存快照、输入相同时不重新打包、部分暂存与手工冲突不会夹带其他编辑、构建失败可修复重试。 [来源图测试](../../packages/cli/tests/source-workspace.test.ts) · [操作锁测试](../../packages/cli/tests/source-operation.test.ts)
- **验收真实 CI。** 提交快照 A 后将上游改为同版本 B。本地用 B 开发、测试、构建，未更新的应用提交在没有上游的 Forgejo runner 用 A。覆盖缺包、损坏、过期成员清单、残留源码接线、已有安装和缓存，以及误用另一份 CLI。再提交 B，带着 A 的任务缓存重跑，检查最终产物。容器内重新安装的应用还须在镜像构建阶段验证采用版本。 [starter 打包验收](../../packages/create/scripts/smoke-starter.ts)
