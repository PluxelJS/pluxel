# Workbench 视觉规则

本页维护视觉层次、交互状态和主题实现规则。交互取舍见 [Workbench 设计原则](../../../engineering/WORKBENCH_DESIGN.md)。Mantine 使用及扩展边界见 [UI Library](../../../engineering/UI_LIBRARY.md)，主题源码入口见 [theme README](./src/theme/README.md)。

## 阅读层次

表面层次帮助用户区分工作区工具、当前文档和文档内的独立信息。工具栏、入口栏、标签栏和侧边 Border 面板共用 canvas，中央文档使用 surface（`--mantine-color-body`），摘要、代码和表头需要区分时使用 raised。用明暗和细线（`--plx-border`）分隔区域，控件和卡片外框使用 `--mantine-color-default-border`。用阴影提示覆盖内容的浮层。通过减少重复标题、包装和空区域提高密度，让正文和控件保持易读、易操作。

正文 13px（`sm`），控件高度与字号由公开主题 `@pluxel/workbench/mantine` 的组件 `vars` 统一；页面直接使用 Mantine size props，不在全局 SCSS 重写控件尺寸。共享 SCSS 只承担 Shell 布局与跨领域中性表面，业务页面不定义另一套控件皮肤。

## 交互状态

标签、目录行和导航入口共用状态背景语义，不能各自拼接不同透明度的强调色。

| 状态               | 表现                                                          |
| ------------------ | ------------------------------------------------------------- |
| 普通               | 使用所属区域背景，文字保持可读                                |
| 悬停               | 轻量 hover 背景，提示可操作，不冒充选中                       |
| 活跃选中           | 明确 selected 背景；可附选中边线，不能只靠文字或细线辨认      |
| 非活跃容器中的选中 | 低强调的 inactive-selected 背景，保留选择事实但不争夺当前焦点 |
| 键盘焦点           | 独立 `focus-visible` 轮廓，与 hover 和 selected 可同时存在    |

hover 不覆盖选中背景；失焦也不清除选中事实。强调色表达操作与选择，错误、警告、成功使用对应语义色。运行状态圆点不代替选择反馈，文本与图标不能只靠颜色传递必要信息。

## 动效

悬停、焦点和折叠即时呈现新状态。需要引导注意力的浮层用短淡入，遮罩用半透明底色区分前后层次。关系变化可用透明度过渡标识。浮层、通知和依赖图遵循系统的减少动态效果偏好。取舍依据见 [动效帮助辨认变化](../../../engineering/WORKBENCH_DESIGN.md#动效帮助辨认变化)。

## 所有者与验收

主题结构（尺寸、字体、颜色名称、组件默认值）由 `packages/workbench/src/mantine/theme.ts` 拥有，Shell 与插件 renderer 共用。颜色流为 accent presets → `theme/core/themeModel.ts` 的中性层、状态色与 CSS 变量 → Mantine 和布局调用方。Mantine 已有的文字、表面、边框和强调色直接用 `--mantine-*` 变量；`--plx-*` 只保留 `canvas`、`raised`、`border` 和 hover/selected 状态。新增状态先扩展这一权威来源，再让相关消费者复用；不在组件中放原始色值、装饰专用 token 或全局重绘控件家族。

状态变更检查浅/深主题中的普通、悬停、活跃选中、非活跃选中与键盘焦点组合。特别检查鼠标移入选中项后背景不退化、切换容器后原选择仍可辨认；同时检查长名称、窄窗口及插件真实 renderer，不能只验证静态 token 值。
