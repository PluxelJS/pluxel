export const serviceTemplate = `import * as v from 'valibot'
import * as f from 'valibot-form'

const Config = v.object({
  enabled: v.optional(
    v.pipe(
      v.boolean(),
      f.formMeta({ title: '启用示例服务', section: { id: 'runtime', title: '运行时' } }),
    ),
    true,
  ),
  mode: v.optional(
    v.pipe(
      v.picklist(['development', 'production'] as const),
      f.formMeta({ title: '运行环境', section: 'runtime' }),
      f.picklistMeta({
        control: 'segmented',
        labels: { development: '开发', production: '生产' },
      }),
    ),
    'development',
  ),
  endpoint: v.optional(
    v.pipe(
      v.string(),
      v.url(),
      f.formMeta({ title: '上游地址', description: 'URL 约束来自 schema；表单只负责编辑。', section: { id: 'network', title: '网络与重试' } }),
      f.stringMeta({ placeholder: 'https://api.example.com' }),
    ),
    'https://api.example.com',
  ),
  port: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(65535),
      f.formMeta({ title: '监听端口', section: 'network' }),
      f.numberMeta({ step: 1 }),
    ),
    8787,
  ),
  retry: v.optional(
    v.pipe(
      v.object({
        attempts: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(10),
            f.formMeta({ title: '最大次数' }),
            f.numberMeta({ step: 1 }),
          ),
          3,
        ),
        backoffMs: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(100),
            f.formMeta({ title: '退避时间（毫秒）' }),
            f.numberMeta({ step: 100 }),
          ),
          250,
        ),
      }),
      f.formMeta({ title: '重试策略', section: 'network' }),
      f.objectMeta({ variant: 'card', columns: 2 }),
    ),
    { attempts: 3, backoffMs: 250 },
  ),
  allowedOrigins: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.url())),
      f.formMeta({ title: '允许的 Origin', section: 'network' }),
      f.arrayMeta({
        layout: 'list',
        itemLabel: 'Origin',
        addLabel: '添加 Origin',
        defaultItem: 'https://api.example.com',
      }),
    ),
    ['https://api.example.com'],
  ),
})

export default Config`

export const cacheTemplate = `import * as v from 'valibot'
import * as f from 'valibot-form'

const Config = v.object({
  backend: v.optional(
    v.pipe(
      v.picklist(['memory', 'redis'] as const),
      f.formMeta({ title: '缓存后端' }),
      f.picklistMeta({
        control: 'segmented',
        labels: { memory: '内存', redis: 'Redis' },
      }),
    ),
    'memory',
  ),
  namespace: v.optional(
    v.pipe(
      v.string(),
      f.formMeta({ title: '命名空间' }),
      f.stringMeta({ placeholder: 'pluxel' }),
    ),
    'pluxel',
  ),
  ttl: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      f.formMeta({ title: 'TTL（秒）' }),
      f.numberMeta({ step: 60 }),
    ),
    3600,
  ),
})

export default Config`

export const releaseTemplate = `import * as v from 'valibot'
import * as f from 'valibot-form'

const Config = v.object({
  channel: v.optional(
    v.pipe(
      v.picklist(['canary', 'stable'] as const),
      f.formMeta({ title: '发布通道' }),
      f.picklistMeta({
        control: 'segmented',
        labels: { canary: 'Canary', stable: 'Stable' },
      }),
    ),
    'canary',
  ),
  dryRun: v.optional(
    v.pipe(
      v.boolean(),
      f.formMeta({ title: '仅生成计划' }),
    ),
    true,
  ),
  targets: v.optional(
    v.pipe(
      v.array(v.string()),
      f.formMeta({ title: '目标环境' }),
      f.arrayMeta({
        layout: 'list',
        itemLabel: '环境',
        addLabel: '添加环境',
        defaultItem: 'staging',
      }),
    ),
    ['staging'],
  ),
})

export default Config`

export const presets = {
	service: { label: '服务运行时', code: serviceTemplate },
	cache: { label: '缓存插件', code: cacheTemplate },
	release: { label: '发布流程', code: releaseTemplate },
} as const

export type PresetId = keyof typeof presets
export type PlaygroundSelection = PresetId | 'custom'

export function isPresetId(value: string): value is PresetId {
	return value in presets
}
