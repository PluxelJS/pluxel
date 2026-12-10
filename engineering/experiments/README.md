# 工程实验

各实验固定工具版本、输入和观察边界，正式实现从[工程索引](../README.md)定位。

| 实验                                                 | 问题                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| [tsgo Content Mapper](tsgo-content-mapper/README.md) | 非标准源码输入在语言服务中的映射与诊断边界                                |
| [Elysia declarations](elysia-declarations/README.md) | 独立安装下的泛型声明兼容性与最小复现                                      |
| [Command 的 Cap’n Web 调用链](command-pipeline.mjs)  | 能否一次 POST 串起三个命令，以及在同一 WebSocket 上按结果决定下一步       |
| [作者规则与 AST 复用](authoring-rule-pass.mjs)       | 同一模块分别启用包规则和 transform 规则，能否共用一棵树且每条规则实际报告 |

作者规则实验从仓库根运行 `vp exec node engineering/experiments/authoring-rule-pass.mjs`，使用锁文件中的 OXC parser 和生产作者规则。先做完整检查再用同版本源码执行 correctness，打印每次的解析调用数。[输入、计数与验收边界](../proposals/TOOLCHAIN_CONSOLIDATION.md#一次解析怎样验收)

其他实验的运行方法和观察见各自 README。上游能力探测另见 [spikes](../spikes/README.md)。

## 命令调用链实验

```sh
vp run @pluxel/commands#compile
vp exec node engineering/experiments/command-pipeline.mjs
```

实验手工组装地点、天气、行李建议三个具名 RPC 方法，检查 HTTP 批量执行、上游拒绝传播和 WebSocket 会话内分支。[Host 端到端回归](../../packages/services/tests/services/command-export.test.ts) 从已提交登记生成契约包，并通过独立消费进程验证业务端点。
