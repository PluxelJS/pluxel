# valibot-form 使用指南

使用 `valibot-form` 为 Valibot schema 添加展示偏好；校验仍由 schema 负责。

## 基础用法

字段标题、说明和渲染偏好集中写在 `formMeta()`；requiredness、选项、格式和范围继续由 Valibot schema 与 validation 描述：

```ts
import * as v from 'valibot'
import {
	arrayMeta,
	formMeta,
	numberMeta,
	objectMeta,
	picklistMeta,
	recordMeta,
	stringMeta,
	unionMeta,
} from 'valibot-form'

const schema = v.pipe(
	v.string(),
	formMeta({ title: '用户名' }),
	stringMeta({ placeholder: '请输入用户名' }),
)
```

## 类型映射表

| Valibot 类型                | Meta 函数      | 默认控件    | 说明                                        |
| --------------------------- | -------------- | ----------- | ------------------------------------------- |
| `v.string()`                | `stringMeta`   | TextInput   | `control` 可切换 textarea / password / code |
| `v.number()`                | `numberMeta`   | NumberInput | 仅数字输入（无 slider）                     |
| `v.boolean()`               | —              | Switch      | 无需额外 metadata                           |
| `v.picklist()`              | `picklistMeta` | Select      | 可切换 segmented / radio                    |
| `v.array()`                 | `arrayMeta`    | List        | 可切换 grid / picker                        |
| `v.record()`                | `recordMeta`   | Table       | 可切换 list                                 |
| `v.object()`                | `objectMeta`   | Card        | 可切换 stack / 可折叠                       |
| `v.variant()` / `v.union()` | `unionMeta`    | Select      | 可切换 segmented / radio / switch           |

## 通用字段元数据 (formMeta)

`formMeta()` 会把 `title` 和 `description` 写入 Valibot 标准 `metadata()` action，并在同一 action 中携带表单展示策略：

```ts
v.pipe(
	v.string(),
	formMeta({
		title: '字段标题',
		description: '显示在控件上方的说明',
		help: '显示在控件下方的帮助文本',
		hint: '悬停提示（tooltip）',
		badge: '新', // 或 { label: '新', color: 'blue' }
		hidden: false,
		disabled: false,
		readOnly: false,
		section: 'basic',
		layout: {
			span: 2,
			full: true,
			align: 'start',
		},
	}),
)
```

原生 `v.title()`、`v.description()` 与 `v.metadata({ title, description })` 仍可被读取；同一字段重复声明时按 pipe
顺序由最后一个对应属性生效。标准用法优先用一次 `formMeta()` 集中描述。

## 字符串字段 (stringMeta)

```ts
v.pipe(
	v.string(),
	formMeta({ title: '用户名' }),
	stringMeta({
		control: 'text', // text | textarea | password | code
		placeholder: '请输入用户名',
	}),
)
```

多行文本：

```ts
v.pipe(v.string(), formMeta({ title: '简介' }), stringMeta({ control: 'textarea', rows: 4 }))
```

Valibot 校验会自动提取 `minLength` / `maxLength` 等限制。  
`v.email()` / `v.url()` / `v.hexColor()` 会被识别为格式提示，但 UI 控件仍保持实用输入。

## 数字字段 (numberMeta)

```ts
v.pipe(
	v.number(),
	v.minValue(0),
	v.maxValue(9999),
	formMeta({ title: '价格' }),
	numberMeta({ step: 0.01 }),
)
```

范围、整数和倍数约束分别使用 `v.minValue()`、`v.maxValue()`、`v.integer()` 和
`v.multipleOf()`；`numberMeta.step` 只控制输入步进。

## 布尔字段

```ts
v.pipe(v.boolean(), formMeta({ title: '启用通知' }))
```

## 枚举/选择字段 (picklistMeta)

```ts
v.pipe(
	v.picklist(['dev', 'prod'] as const),
	formMeta({ title: '环境' }),
	picklistMeta({
		labels: { dev: '开发', prod: '生产' },
		placeholder: '选择环境',
		control: 'segmented', // select | segmented | radio
	}),
)
```

数值 `1` 和字符串 `'1'` 是两个独立选项。`disabled` 按原始类型匹配。需要给这两个值使用不同文案时，用 `entries` 分别提供 `value` 与 `label`。

多选使用数组包裹选项。

```ts
v.pipe(
	v.array(
		v.pipe(
			v.picklist(['read', 'write', 'admin'] as const),
			picklistMeta({
				labels: { read: '读取', write: '写入', admin: '管理' },
				searchable: true,
				clearable: true,
			}),
		),
	),
	formMeta({ title: '权限' }),
	arrayMeta({ layout: 'picker' }),
)
```

## 数组字段 (arrayMeta)

数组项类型应通过 schema 本身描述：

```ts
v.pipe(
	v.array(v.string()),
	v.minLength(1),
	v.maxLength(10),
	formMeta({ title: '标签' }),
	arrayMeta({
		layout: 'list', // list | grid | picker
		addLabel: '添加标签',
		itemLabel: '标签',
	}),
)
```

`layout: 'picker'` 使用一个多选控件，每种选项可选一次。数组的 `maxLength` 和选项控件的 `max` 共同限制可选数量。逐行添加、删除与排序按钮的设置用于 list 和 grid 布局。

## Record 字段 (recordMeta)

```ts
v.pipe(
	v.record(v.string(), v.number()),
	formMeta({ title: '阈值表' }),
	recordMeta({
		layout: 'table', // table | list
		key: { label: 'Key', placeholder: '如 api-key' },
		value: { label: 'Value', placeholder: '数值' },
		addLabel: '添加一项',
	}),
)
```

Record 会根据 value schema 渲染对应控件。移动行调整当前表单的显示顺序。需要保存顺序时使用数组。

## Object 字段 (objectMeta)

```ts
v.pipe(
	v.object({
		name: v.pipe(v.string(), formMeta({ title: '姓名' })),
		age: v.pipe(v.number(), formMeta({ title: '年龄' })),
	}),
	formMeta({ title: '用户信息' }),
	objectMeta({
		variant: 'card', // card | stack
		collapsible: true,
	}),
)
```

## Union 字段 (unionMeta)

```ts
v.pipe(
	v.variant('type', [
		v.object({ type: v.literal('http'), url: v.string() }),
		v.object({ type: v.literal('ws'), endpoint: v.string() }),
	]),
	formMeta({ title: '连接类型' }),
	unionMeta({
		control: 'segmented',
		labels: { http: 'HTTP', ws: 'WebSocket' },
	}),
)
```

`unionMeta` 支持：

- `control`: select / segmented / radio / switch
- `labels` / `descriptions`: 自定义分支文案
- `expose`: auto / always / never（是否显式渲染 discriminator 字段）
- `preserve` 控制切回原分支时是否恢复本地草稿。刷新相同的字段描述或移动数组行会保留该草稿，reset 会清除它。提交包含公共字段、判别值和当前分支。
- `compact`: 是否去掉 Card 边框

`v.variant(key, options)` 按声明的 `key` 选择分支，数值与字符串判别值分别匹配。普通 `v.union` 可以通过互斥的原始输入形状识别分支。例如 `false | { path?: string }` 会显示当前保存的布尔值或对象，选择布尔分支会写回 `false`。对象分支使用相同的键和类型时，显式使用 `v.variant` 能使选择有据可依。

## 布局规则

自动布局与覆盖优先级见[布局规则](./LAYOUT_DESIGN_GUIDELINES.md)。

## AutoForm 草稿与提交

`AutoForm({ schema })` 的 `formOptions.defaultValues`、validator 与 `onSubmit({ value })` 使用
`InferInput<typeof schema>`。Schema 用于字段计划；表单不会自动解析或转换提交值。
需要 schema 校验时显式配置 `validators`；需要转换输出时，在提交边界调用 `v.safeParse(schema, value)`
并处理 issues。`AutoForm({ fields })` 从必填 `defaultValues` 推导草稿类型，不承诺 schema 输出。
`formOptions` 使用导出的 `AutoFormOptions<TValues>`（原生 TanStack options）；拼错的 option 不再被字典类型接受。

`AutoForm.Actions` 与 `useAutoFormContext()` 的 `submit()` 返回 `Promise<void>`，等待异步 `onSubmit`，
并将拒绝交给调用方。原生 `<form>` submit 是事件入口，不能由浏览器等待；`onSubmit` 应自行处理保存失败并展示反馈，
或由调用 `submit()` 的代码显式 `await/catch`。表单不把网络失败改写为校验成功，也不自动清除草稿。

```tsx
<AutoForm
	schema={schema}
	formOptions={{
		defaultValues: { count: '12' },
		onSubmit: async ({ value }) => {
			const result = v.safeParse(schema, value)
			if (!result.success) {
				showIssues(result.issues)
				return
			}
			try {
				await save(result.output)
			} catch (error) {
				showSaveError(error)
			}
		},
	}}
>
	<AutoForm.Fields />
	<button type="submit">保存</button>
</AutoForm>
```

以上提交片段中的 `schema`、`save` 与反馈函数由应用提供；字符串转数字的 schema 仍接收字符串草稿。
