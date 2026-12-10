# 工具链收敛实施记录

插件包和应用编译的现行契约已并入[工程工具链](../TOOLCHAIN.md)。开发者入口、修复和交付从[插件包指南](../../docs/development/plugin-package.md)与[Vite 源码指南](../../docs/development/tooling.md#source-build-boundary)开始。

## 实施取舍

- 独立插件的预检由 `pluginPackage()` 执行。一次性构建复用预检的目标分析，输出插件核对实际 chunk，制品声明在可等待的 `build:done` 核对。CLI 保留用户配置、成功回调和资源释放的编排。首次预检错误早于输出清理。
- 框架包仅从 `./plugins` 暴露 `@pluxel/hmr`、且还提供 `@pluxel/source` 框架入口时，插件目标沿伴生入口的源码与静态 chunk 追踪。Services 的 Node 专用服务入口因此继续拥有独立的平台语义。
- tsdown 把已监听依赖的 `package.json` 更改视作配置重启。清单触发的重载只遇到目标检查失败时，本轮在重新登记依赖路径后报告错误。修复同一文件可由原生 watcher 发起下一轮。
- Vite 的公开源码入口为 `pluxel()`，Host 和 Vitest 自行装配所需环境。Dedicated Worker 通过自己的插件工厂选择能力。旧 Vite source adapter、Host modules 和公开 Oxlint 接线已迁走。数据库源码集成只在选择它的路径加载。
- 包与编译器共享 14 条规则的判定，编译器启用其中 11 条 correctness。显式修复通过私有 Oxlint 适配器使用原生作用域和 token。规则的非抑制判定、框架绑定和源码范围在两条路径共用。

## 一次解析怎样验收

从仓库根运行真实规则分发。两个检查轮次共用一棵 OXC 解析树，随后 lowering 可以读取同版本的结构事实。

```sh
vp exec node engineering/experiments/authoring-rule-pass.mjs
# all: 1 parse, 14/14 rules reported
# correctness: 0 parse, 11/11 rules reported
```

[解析计数回归](../../packages/rolldown/tests/authoring-source.test.ts)覆盖语言和源码变更、语法错误、中文与 emoji 偏移。[规则回归](../../packages/rolldown/tests/oxlint.test.ts)比对现有样例、别名和命名空间行为，并校验可修复结果。

## 入口验收

- 直接 tsdown 预设和真实 CLI 验证预检、输出审计、资源释放与 watch 恢复。真实 Services 构建包含伴生插件产物与 Workbench 声明核对。[包构建测试](../../packages/rolldown/tests/plugin-build.test.ts) · [CLI 构建测试](../../packages/cli/tests/build.test.ts)
- Vite 回归覆盖分环境的包身份、上游 source map、Worker 编译和目标声明，应用交付回归覆盖 standalone 与 modules 两种编译拒绝。[Vite 回归](../../packages/rolldown/tests/vite/plugin-source.test.ts) · [应用构建回归](../../packages/rolldown/tests/application-plugin.test.ts)
- 独立 tarball 的脚手架验收包含坏输入保留旧产物、安装后的 `lint --fix`、两种包构建入口，以及默认 Vite 编译器的加载边界。[安装包验收脚本](../../packages/create/scripts/smoke-starter.ts)
