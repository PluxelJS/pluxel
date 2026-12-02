---
title: 跨仓库源码开发
description: 在保持 Git 仓库、工作区和 lockfile 独立的前提下联调本地源码。
---

开发机从绑定的 Git worktree 加载框架和插件。CI 从应用提交中的 `.ci/pluxel/` 安装同一批包。根 `pnpm-lock.yaml` 供本地开发使用。

<span id="准备-checkout-和-cli"></span>

## 首次接入开发机

在 Pluxel checkout 安装依赖并构建 CLI，再用该 CLI 接入应用或独立插件。首次安装发生在这一步，应用可以使用尚未发布的私有包。

```sh
git submodule update --init --recursive
vp install --frozen-lockfile
vp run @pluxel/cli#compile
vp run pluxel source install --root /path/to/app
```

CLI 从自身所属 checkout 取得 Pluxel。应用还使用其他源码仓库时，在 `pluxel.sources.jsonc` 中声明身份，并用上游 CLI 执行 `vp run pluxel source register /path/to/checkout`。注册表供首次选择候选，各应用的实际绑定保存在本机的 `.pluxel/development.json`。要切换某一绑定，执行 `source install --checkout <worktree>`。切换 Pluxel 自身时，从目标 checkout 执行 `vp run pluxel source install --root /path/to/app --checkout .`。

```jsonc
{
	"version": 1,
	"sources": ["https://github.com/PluxelJS/chatbot"],
	"singletons": ["drizzle-orm"],
}
```

只有需要跨包共享同一物理实例的依赖才列入 `singletons`。安装出现冲突时，按诊断列出的消费成员、声明方和解析路径统一上游安装。应用提交根 pnpm hook、来源声明和开发锁，Git 忽略本机的 `.pluxel/`。已有自定义 pnpm hook 时，安装命令会指出组合位置。

## 在应用提交源码更新

```sh
vp exec pluxel source commit --all -m "更新订单导出"
```

`--all` 暂存整个应用的新增、修改和删除。需要保留部分修改时，先 `git add -p`，再运行 `vp exec pluxel source commit -m "说明"`。只更新上游包也可直接运行后者。CLI 按暂存的消费依赖选包，在绑定的上游目录调用现有构建任务，复用 Vite+ 缓存，从包目录导出归档，再暂存有效变更并创建本地 Git 提交。没有变化时直接结束。提交被钩子拒绝后，检查暂存区、修正问题并重跑同一命令。

`vp exec pluxel source` 列出当前消费路径和 HEAD 中的归档。普通业务提交也可以沿用已有归档。修改依赖声明、补丁、workspace 配置或开发锁后，用 `source commit` 一起刷新归档与 CI 锁。

## 从干净 checkout 运行 CI

```sh
export PLUXEL_SOURCE_MODE=archive
vp install --frozen-lockfile
vp exec pluxel source doctor
vp run setup
vp run verify
```

CI 只检出应用。提交的 pnpm hook 在安装前核对应用输入、归档和 CI 锁的摘要。安装后，项目自己的 CLI 从各消费成员检查实际包内容、CLI 入口和 singleton。把 `PLUXEL_SOURCE_MODE=archive` 设为整个作业的环境变量，Docker 安装阶段同理。可复用 pnpm store 和 Vite 任务缓存，应用任务的缓存输入应包含模式和 `.ci/pluxel/pnpm-lock.yaml`。已接入 Git 源码的开发目录继续使用本地绑定；测试 CI 时另检出一份应用。

<span id="何时重新安装或构建"></span>

## 继续本地联调

- 调整上游包依赖或包名后，在应用运行 `vp exec pluxel source install`，再用 `vp exec pluxel source doctor` 检查实际接线。
- 需要在提交前试用编译产物时，执行 `vp exec pluxel source build`。定向构建用 `vp exec pluxel source build --package @pluxel/core`。运行中的应用按[开发控制台](./dev-console.md#hmr-批次控制)应用变更。

<span id="文档skill-与接入状态"></span>

## 开发文档与 skill

Git 模式的 `source install` 同时接入文档和 skill。使用归档或发行包时，安装依赖后执行 `vp exec pluxel workspace setup`。项目通过 `docs/pluxel` 和 `.agents/skills/pluxel-development` 读取对应版本的内容，也可直接运行 `vp exec pluxel docs plugin-development/testing.md`。

<span id="统一外部依赖"></span>

## 工作区依赖版本治理与 Catalog

Pluxel 推荐使用 pnpm Catalog 统一约束第三方依赖版本，避免多包依赖版本漂移：

```sh
# 自动迁移 package.json 中的第三方裸版本至 catalog
vp exec pluxel pncat migrate --yes --no-install

# 将工作区 catalog 版本与官方政策对齐
vp exec pluxel workspace sync

# 安装依赖并生成锁文件
vp install

# 检查当前依赖是否符合规范
vp exec pluxel workspace sync --check
```

- `pncat.config.ts`：定义依赖的分组（如 `runtime`、`test`、`tooling`）与归类规则。
- `workspace sync --check`：在 CI 中执行检查，若存在未受管的裸版本或版本冲突则非零退出。
