import { createContext, useContext, type ReactElement, type ReactNode } from 'react'
import { resolveFormLocale } from '../../../core/localizedText'

export interface AutoFormTexts {
	readonly fieldHintAria: string
	readonly nullable: Readonly<{
		currentNull: string
		setNull: string
		setNullAria: (label: string) => string
		setEmptyAria: (label: string) => string
		setEmptyList: string
		setEmptyObject: string
	}>
	readonly actions: Readonly<{
		moveUp: string
		moveDown: string
		moveUpLocalTitle: string
		moveDownLocalTitle: string
		remove: string
		add: string
		actionsHeader: string
		expand: string
		collapse: string
	}>
	readonly array: Readonly<{
		itemLabel: string
		addItem: string
		addNamedItem: (itemLabel: string) => string
		emptyHint: string
		newRow: string
		pendingItemAria: string
		dragToReorder: string
	}>
	readonly record: Readonly<{
		keyLabel: string
		valueLabel: string
		addRecord: string
		addNamedRecord: (label: string) => string
		duplicateKey: string
		emptyHint: string
	}>
	readonly picklist: Readonly<{
		nothingFound: string
	}>
	readonly union: Readonly<{
		on: string
		off: string
		optionIndex: (index: number) => string
		emptyBranch: string
		selectPlaceholder: string
		protectedSwitchError: string
		missingReadOnlySwitchError: string
	}>
	readonly secret: Readonly<{
		unset: string
		saved: string
		sealedVault: string
		hostDeclared: string
		clear: string
		undo: string
		clearOnSave: string
		minLengthError: (min: number) => string
		invalidJsonError: string
		invalidBase64Error: string
	}>
	readonly validation: Readonly<{
		jsonError: string
	}>
	readonly locks: Readonly<{
		unaddressableRootKey: string
		unsafePropertyName: string
		unsupportedCollectionItems: string
		protectedCollectionValues: string
	}>
	readonly debug: Readonly<{
		valuesTab: string
		errorsTab: string
	}>
}

export type AutoFormTextsOverrides = Readonly<{
	fieldHintAria?: string
	nullable?: Partial<AutoFormTexts['nullable']>
	actions?: Partial<AutoFormTexts['actions']>
	array?: Partial<AutoFormTexts['array']>
	record?: Partial<AutoFormTexts['record']>
	picklist?: Partial<AutoFormTexts['picklist']>
	union?: Partial<AutoFormTexts['union']>
	secret?: Partial<AutoFormTexts['secret']>
	validation?: Partial<AutoFormTexts['validation']>
	locks?: Partial<AutoFormTexts['locks']>
	debug?: Partial<AutoFormTexts['debug']>
}>

const ZH_CN_TEXTS: AutoFormTexts = Object.freeze({
	fieldHintAria: '字段提示',
	nullable: Object.freeze({
		currentNull: '当前输入为 null',
		setNull: '设为 null',
		setNullAria: (label: string) => `${label} · 设为 null`,
		setEmptyAria: (label: string) => `${label} · 设置空值`,
		setEmptyList: '设为空列表',
		setEmptyObject: '设为空对象',
	}),
	actions: Object.freeze({
		moveUp: '上移',
		moveDown: '下移',
		moveUpLocalTitle: '在当前表单中上移',
		moveDownLocalTitle: '在当前表单中下移',
		remove: '删除',
		add: '添加',
		actionsHeader: '操作',
		expand: '展开',
		collapse: '折叠',
	}),
	array: Object.freeze({
		itemLabel: '条目',
		addItem: '添加一项',
		addNamedItem: (itemLabel: string) => `添加${itemLabel}`,
		emptyHint: '暂无数据，点击下方按钮添加一项。',
		newRow: '新增',
		pendingItemAria: '新增项',
		dragToReorder: '拖拽以调整顺序...',
	}),
	record: Object.freeze({
		keyLabel: 'Key',
		valueLabel: 'Value',
		addRecord: '添加记录',
		addNamedRecord: (label: string) => `添加${label}`,
		duplicateKey: 'Key 已存在',
		emptyHint: '暂无配置项',
	}),
	picklist: Object.freeze({
		nothingFound: '无匹配项',
	}),
	union: Object.freeze({
		on: '开启',
		off: '关闭',
		optionIndex: (index: number) => `选项 ${index + 1}`,
		emptyBranch: '此选项无需额外配置',
		selectPlaceholder: '选择类型',
		protectedSwitchError: '当前选项包含受保护的值，无法切换。',
		missingReadOnlySwitchError: '目标选项缺少必填的只读值，无法切换。',
	}),
	secret: Object.freeze({
		unset: '未设置',
		saved: '已保存',
		sealedVault: '来自密封 Vault',
		hostDeclared: '来自宿主声明',
		clear: '清除',
		undo: '撤销',
		clearOnSave: '保存时清除',
		minLengthError: (min: number) => `至少输入 ${min} 个字符。`,
		invalidJsonError: '请输入有效的 JSON。',
		invalidBase64Error: '请输入有效的 Base64。',
	}),
	validation: Object.freeze({
		jsonError: 'JSON 格式错误',
	}),
	locks: Object.freeze({
		unaddressableRootKey:
			'此顶层字段名无法通过表单路径表示。请重命名字段，或将它放入普通命名的对象或记录中再编辑。',
		unsafePropertyName: '此属性名无法通过配置编辑器安全写入。',
		unsupportedCollectionItems: '此字段包含无法编辑的子项，已保留原有值。',
		protectedCollectionValues: '此字段包含受保护的保存值，无法整项替换。',
	}),
	debug: Object.freeze({
		valuesTab: '表单值',
		errorsTab: '错误信息',
	}),
})

const EN_TEXTS: AutoFormTexts = Object.freeze({
	fieldHintAria: 'Field hint',
	nullable: Object.freeze({
		currentNull: 'Current value is null',
		setNull: 'Set to null',
		setNullAria: (label: string) => `${label} · Set to null`,
		setEmptyAria: (label: string) => `${label} · Set empty value`,
		setEmptyList: 'Set to empty list',
		setEmptyObject: 'Set to empty object',
	}),
	actions: Object.freeze({
		moveUp: 'Move up',
		moveDown: 'Move down',
		moveUpLocalTitle: 'Move up in this form',
		moveDownLocalTitle: 'Move down in this form',
		remove: 'Remove',
		add: 'Add',
		actionsHeader: 'Actions',
		expand: 'Expand',
		collapse: 'Collapse',
	}),
	array: Object.freeze({
		itemLabel: 'Item',
		addItem: 'Add item',
		addNamedItem: (itemLabel: string) => `Add ${itemLabel}`,
		emptyHint: 'No items yet. Click below to add one.',
		newRow: 'New',
		pendingItemAria: 'New item',
		dragToReorder: 'Drag to reorder...',
	}),
	record: Object.freeze({
		keyLabel: 'Key',
		valueLabel: 'Value',
		addRecord: 'Add entry',
		addNamedRecord: (label: string) => `Add ${label}`,
		duplicateKey: 'Key already exists',
		emptyHint: 'No entries yet',
	}),
	picklist: Object.freeze({
		nothingFound: 'No matching options',
	}),
	union: Object.freeze({
		on: 'On',
		off: 'Off',
		optionIndex: (index: number) => `Option ${index + 1}`,
		emptyBranch: 'No additional configuration required for this option',
		selectPlaceholder: 'Select type',
		protectedSwitchError: 'Current option contains protected values and cannot be switched.',
		missingReadOnlySwitchError:
			'Target option is missing required read-only values and cannot be switched.',
	}),
	secret: Object.freeze({
		unset: 'Not set',
		saved: 'Saved',
		sealedVault: 'From sealed vault',
		hostDeclared: 'From host declaration',
		clear: 'Clear',
		undo: 'Undo',
		clearOnSave: 'Will clear on save',
		minLengthError: (min: number) => `Enter at least ${min} characters.`,
		invalidJsonError: 'Enter valid JSON.',
		invalidBase64Error: 'Enter valid Base64.',
	}),
	validation: Object.freeze({
		jsonError: 'Invalid JSON',
	}),
	locks: Object.freeze({
		unaddressableRootKey:
			'This top-level field name cannot be represented as a form path. Rename it or place it inside a standard object or record to edit.',
		unsafePropertyName: 'This property name cannot be safely written by the config editor.',
		unsupportedCollectionItems:
			'This field contains non-editable items; existing values are preserved.',
		protectedCollectionValues:
			'This field contains protected saved values and cannot be replaced as a whole.',
	}),
	debug: Object.freeze({
		valuesTab: 'Values',
		errorsTab: 'Errors',
	}),
})

/** Resolve built-in `AutoForm` UI strings for a locale with optional partial overrides. */
export function resolveAutoFormTexts(
	locale?: string,
	overrides?: AutoFormTextsOverrides,
): AutoFormTexts {
	const base = resolveFormLocale(locale) === 'en' ? EN_TEXTS : ZH_CN_TEXTS
	if (!overrides) return base
	return {
		fieldHintAria: overrides.fieldHintAria ?? base.fieldHintAria,
		nullable: overrides.nullable ? { ...base.nullable, ...overrides.nullable } : base.nullable,
		actions: overrides.actions ? { ...base.actions, ...overrides.actions } : base.actions,
		array: overrides.array ? { ...base.array, ...overrides.array } : base.array,
		record: overrides.record ? { ...base.record, ...overrides.record } : base.record,
		picklist: overrides.picklist ? { ...base.picklist, ...overrides.picklist } : base.picklist,
		union: overrides.union ? { ...base.union, ...overrides.union } : base.union,
		secret: overrides.secret ? { ...base.secret, ...overrides.secret } : base.secret,
		validation: overrides.validation
			? { ...base.validation, ...overrides.validation }
			: base.validation,
		locks: overrides.locks ? { ...base.locks, ...overrides.locks } : base.locks,
		debug: overrides.debug ? { ...base.debug, ...overrides.debug } : base.debug,
	}
}

interface FormLocaleContextValue {
	readonly locale?: string
	readonly texts: AutoFormTexts
}

const DEFAULT_CONTEXT: FormLocaleContextValue = Object.freeze({
	locale: undefined,
	texts: ZH_CN_TEXTS,
})

const FormLocaleContext = createContext<FormLocaleContextValue>(DEFAULT_CONTEXT)

export function FormLocaleProvider({
	value,
	children,
}: {
	value: FormLocaleContextValue
	children: ReactNode
}): ReactElement {
	return <FormLocaleContext.Provider value={value}>{children}</FormLocaleContext.Provider>
}

export function useFormTexts(): AutoFormTexts {
	return useContext(FormLocaleContext).texts
}

export function useFormLocale(): string | undefined {
	return useContext(FormLocaleContext).locale
}
