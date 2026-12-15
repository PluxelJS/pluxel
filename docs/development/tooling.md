---
title: CLI 与工具链
description: 了解脚手架、插件构建、应用执行、HMR、源码联调和发行检查分别由谁负责。
---

Pluxel CLI（`@pluxel/cli`）是贯穿工作区初始化、代码生成、构建转换、本地调试与包发布的核心命令行工具。终端使用 `vp exec pluxel <command>`，依赖管理和项目任务遵循[统一命令入口](./workspace-toolchain.md#统一命令入口)。

## CLI 命令概览

- **创建脚手架工程**：`vp create @pluxel [directory]`
- **查阅项目离线文档**：`pluxel docs [path]`
- **生成新插件包**：`pluxel new --name @scope/plugin [dir]`
- **插件声明与 peer 检查**　`pluxel lint [--workspace] [--root <目录>] [--fix]`。[检查与修复](./plugin-package.md#检查与修复)
- **构建插件包与应用**：在包目录执行 `vp pack`（配合 `vite.config.ts` 中的 `pack` 配置与 `pluginPackage()` / `pluxelApplication()`）
- **准备词条与生成类型**　`pluxel i18n [--root <package>]`。 [插件国际化](../plugin-development/i18n.md)
- **数据库迁移维护**：`pluxel database generate/check/rebase`（见 [数据库开发](../plugin-development/database.md)）
- **应用发行物打包与校验**：`pluxel distribution create/inspect/verify`
- **发布 npm 包并同步市场**：`pluxel publish --webhook`
- **Agent 终端操作**　`vp exec pluxel agent --help` 按名称列出源码发现、配置预检、开发实例、HMR 与脚本操作。 [命令与 SDK 对照](./agent-sdk.md#终端命令)
- **调用已导出的业务命令**　`vp exec pluxel cmd --contract @my-app/commands/commands.json --help` 离线查看方法和参数，调用时用 `--endpoint` 指向业务端点。[契约包与调用示例](../plugin-development/commands.md#调用已导出的方法)
- **本地多仓联调管理**：`pluxel source register/list/unregister/doctor/build/install`
- **工作区依赖治理与 Catalog 同步**：`pluxel pncat add/remove/migrate/clean` 与 `pluxel workspace sync`

<span id="安装分层"></span>

## CLI 安装与解析层级

为了保障不同环境的一致性，CLI 具备分层查找能力：

- **项目内本地依赖**：建议在 Monorepo 根目录下作为 devDependencies 安装：
  ```sh
  vp add -D @pluxel/cli
  ```
- **全局安装**：全局安装的 CLI 进入已存在本地 `@pluxel/cli` 的项目时，会自动将执行权移交给本地版本，确保与当前工程的版本锁定一致。
- **源码工作区联调**：在本地开发 Pluxel 框架源码时，通过 `pluxel source` 命令族注册本地 checkout。

<span id="构建入口"></span>

## 构建与打包

- **独立插件构建**：在插件子包的 `vite.config.ts#pack` 中显式声明 `entry` 并挂载 `@pluxel/rolldown/config` 的 `pluginPackage()`，执行 `vp pack`（或 `vp run build`）。工具链会自动提取依赖元数据清单（Metadata）、校验目标平台并生成符合 ESM 规范的交付产物与控制材料。
- **宿主应用构建**：宿主工程在 `host/vite.config.ts#pack` 中配置 `pluxelApplication({ delivery })`，将前端静态资产、服务端 Node 模块与依赖打包为生产发行物，并在打包收尾阶段自动生成确定性的 `pluxel-distribution.json`。

<span id="自定义本地-plugin-模板"></span>

## 自定义本地插件模板

应用脚手架、内置插件模板与团队模板使用相同的 `vp install`、`vp run setup`、`vp run verify` 流程。模板的 `package.json` 声明 `packageManager` 和项目 scripts；mise 可提供工具安装与版本固定。README、AGENTS 和生成完成提示沿用这套命令。

`pluxel new` 除了内置的通用插件模板外，也支持基于团队本地目录生成：

```sh
vp exec pluxel new --template ./templates/custom-plugin --name @acme/orders
```

模板根目录需包含 `pluxel-template.jsonc` 声明文件：

```jsonc
{
	"schemaVersion": 1,
	"id": "custom-plugin",
	"packageManager": { "name": "pnpm" },
	"prompts": [
		{
			"name": "description",
			"type": "text",
			"message": "插件包描述",
			"default": "Pluxel plugin: {{ className }}Plugin",
		},
	],
}
```

- 普通文件按字节完整拷贝；
- 以 `.tpl` 结尾的文件在输出时会移除后缀，并将其中的 `{{ key }}` 与 `{{ json key }}` 变量替换为命令行输入的具体值。

内置模板默认通过 `vp install` 安装依赖；本地模板显式传入 `--install` 才安装。`--no-install` 仅生成文件。`packageManager.name` 约束包管理器种类，具体版本由生成项目的 `package.json#packageManager` 固定；`--pm` 可为未固定种类的模板显式选择包管理器，安装仍由 Vite+ 执行。

<span id="source-build-boundary"></span>

## 源码转换与环境边界

Host 的 Vite 配置用 `hostVite({ entry: './src/app.ts' })` 装配专用环境，Vitest 用 `@pluxel/test/vitest` 的 `definePluxelVitestConfig()`。两种预设都检查实际加载的作者源码并生成 Plugin、Part 和配置事实。

普通 Vite 应用使用同一套源码编译。指定 `environments` 时，名称必须来自本次 Vite 配置。插件包直接用 Vite 编译时传 `packageJsonPath` 以使用清单的公开导出身份。应用可用 `sourceSpaces` 为额外源码根指定逻辑名称。

```ts
import { pluxelVite } from '@pluxel/rolldown/vite'
import { defineConfig } from 'vite'

export default defineConfig({
	plugins: [pluxelVite()],
	worker: { format: 'es', plugins: () => [pluxelVite({ target: 'embedded' })] },
})
```

顶层注册处理应用图，`worker.plugins` 为每个 Dedicated Worker 构建创建独立实例。启用数据库迁移源码集成时传 `database: true`。包源码的解析条件由所属环境配置，开发联调通常启用 `@pluxel/hmr`。[Worker 与目标平台](../host/runtime-portability.md#开发与交付)

<span id="hmr-失败与自动恢复"></span>

## HMR 状态管理与更新恢复

Pluxel 的热更新机制对插件运行意图具有持久化记忆能力：

- **编译或求值错误阶段**：若源码存在语法错误或导入缺失，系统会拦截该批次并保持旧版本插件继续对外服务。
- **运行期初始化阶段**：若新插件的配置校验或 `init()` 抛出异常，该节点会被标记为不可用，但不会破坏其他运行中的健康插件。在修复代码并保存后，系统会在下一次文件变更时自动尝试恢复该节点。
- **批次状态展示**：在控制台顶部会展示最新一次 HMR 批次的结果与触发文件路径，便于快速定位引发更新失败的具体代码。
