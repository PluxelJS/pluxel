---
title: 开发与工作流
description: 掌握 Pluxel 插件与应用的开发、代码检查、调试测试与构建发布流程。
---

本章节介绍开发 Pluxel 应用与插件时的常用工具、工作流与调试指南。

## 任务指南导航

| 任务场景                             | 指南文档                                      | 主要内容                                                   |
| :----------------------------------- | :-------------------------------------------- | :--------------------------------------------------------- |
| 查插件文件与地址，定位 Part 和配置   | [源码查询（Inspect）](./inspection.md)        | 终端或脚本从包名和目录发现定义，按返回的地址查声明         |
| 运行类型检查、代码 Lint 与自动化测试 | [工作区工具链](./workspace-toolchain.md)      | 使用 Vite+ 执行任务与提交钩子，使用 Pitchfork 管理开发服务 |
| 编写插件单元测试与集成测试           | [插件测试](../plugin-development/testing.md)  | 基于真实宿主容器执行依赖注入、生命周期与回执断言测试       |
| 配置自动化、插件启停与远程脚本       | [Host 自动化脚本](./scripts.md)               | 普通 TypeScript SDK、条件修改、实际采用与运行查询          |
| 插件业务方法、配置类型与材料同步     | [插件控制类型](./plugin-control.md)           | 生成 class 声明、配置源码描述、实例调用与同步              |
| 运行中调试、HMR 批次控制与日志查询   | [开发控制台（Dev Console）](./dev-console.md) | 在开发服务运行期间执行测试脚本、修改配置并精准控制热替换   |
| 跨仓库联调与 CI                      | [源码工作区管理](./source-workspaces.md)      | 选择上游 Git SHA 或应用归档，完成安装与验证                |
| 理解官方脚手架项目结构               | [单体仓库脚手架指南](./starter-monorepo.md)   | 了解模板工程的模块划分、依赖管理与常用 package scripts     |
| CLI 命令系统与编译机制               | [CLI 与构建工具](./tooling.md)                | 了解 Pluxel CLI 的指令设计、Rollup/Vite 插件转换与打包逻辑 |
| 检查与发布独立插件包                 | [插件包指南](./plugin-package.md)             | 检查和修复源码与 peer，验证发布产物                        |
| 生产部署与单体二进制打包             | [应用交付与打包部署](./distribution.md)       | 构建生产运行时发行物、打包原生依赖与静态资产               |
| 发布插件与体验市场                   | [插件市场](./plugin-market.md)                | GitHub Actions 发布与通知、PNPR 沙箱和目录管理             |

## 开发调试工作流建议

- **日常逻辑开发**：推荐在业务插件中优先编写纯单元测试或隔离宿主测试（`@pluxel/test`），验证业务逻辑与依赖注入行为。
- 用普通 Node 脚本查询源码、定位多个包的配置并批量编辑部署 YAML。Host 执行的脚本从 `@pluxel/agent-sdk/host` 导入类型。 [Agent SDK](./agent-sdk.md)
- **在线服务联调**：使用项目的开发脚本（如 `vp run dev` 或 `vp run dev:local`）启动应用，通过控制台执行交互式运行脚本（`agent run-script`），并在需要连续修改代码时利用 `agent control-hmr pause` / `apply` 批次控制确保状态平稳迁移。
- **查阅项目文档**：可通过 `pluxel docs <path>` 查看当前工作区或依赖包自带的离线文档。
