import { isLocale, locales, m } from '#i18n'
import {
	ActionIcon,
	type ActionIconProps,
	Box,
	ColorSwatch,
	Collapse,
	Divider,
	Group,
	Paper,
	Popover,
	Radio,
	rgba,
	ScrollArea,
	SegmentedControl,
	Stack,
	Text,
	Tooltip,
	useComputedColorScheme,
	useMantineColorScheme,
} from '@mantine/core'
import { IconCheck, IconMoonStars, IconPalette, IconSun } from '@tabler/icons-react'
import { useCallback, useState, type CSSProperties } from 'react'
import { useAppLocale } from '../../app/frames/AppLocaleProvider'
import { useAccentTheme } from './useAppTheme'

export interface ColorSchemeToggleProps extends Omit<ActionIconProps, 'children' | 'onClick'> {
	label?: string
}

export function ColorSchemeToggle({
	label = '切换明暗主题',
	variant = 'default',
	size = 'lg',
	radius = 'xl',
	...props
}: ColorSchemeToggleProps) {
	const { setColorScheme } = useMantineColorScheme()
	const computed = useComputedColorScheme('light', { getInitialValueInEffect: true })

	const toggle = () => {
		setColorScheme(computed === 'dark' ? 'light' : 'dark')
	}

	return (
		<Tooltip label={computed === 'dark' ? '切换至浅色模式' : '切换至深色模式'}>
			<ActionIcon
				variant={variant}
				size={size}
				radius={radius}
				onClick={toggle}
				aria-label={label}
				{...props}
			>
				{computed === 'dark' ? <IconSun size={18} /> : <IconMoonStars size={18} />}
			</ActionIcon>
		</Tooltip>
	)
}

export interface ThemeCustomizerProps {
	compact?: boolean
}

export function ThemeCustomizer({ compact = false }: ThemeCustomizerProps) {
	const { locale, setLocale } = useAppLocale()
	const options = { locale }
	const appearanceLabel = m['appearance.label']({}, options)
	const schemeLabel = m['appearance.colorScheme']({}, options)
	const { colorScheme, setColorScheme } = useMantineColorScheme()
	const [expanded, setExpanded] = useState(false)
	const [opened, setOpened] = useState(false)
	const { accentKey, setAccentTheme, presets } = useAccentTheme()

	const handleColorChange = useCallback(
		(key: string) => {
			setAccentTheme(key)
		},
		[setAccentTheme],
	)

	const currentPreset = presets.find((preset) => preset.key === accentKey) ?? presets[0]
	const schemeControl = (
		<Box>
			<Text size="xs" c="dimmed" mb={6}>
				{schemeLabel}
			</Text>
			<SegmentedControl
				fullWidth
				size="xs"
				aria-label={schemeLabel}
				value={colorScheme}
				onChange={(value) => setColorScheme(value as 'light' | 'dark' | 'auto')}
				data={[
					{ value: 'light', label: m['appearance.lightMode']({}, options) },
					{ value: 'dark', label: m['appearance.darkMode']({}, options) },
					{ value: 'auto', label: m['appearance.systemMode']({}, options) },
				]}
			/>
		</Box>
	)
	const accentPicker = (
		<Box>
			{compact ? null : (
				<Text size="xs" c="dimmed" mb={6}>
					{m['appearance.accentColor']({}, options)}
				</Text>
			)}
			<ScrollArea.Autosize maw={compact ? 260 : '100%'} type="never">
				<Group gap={6} wrap="wrap">
					{presets.map((preset) => {
						const name = m[`appearance.accent.${preset.key}`]({}, options)
						const selected = accentKey === preset.key
						return (
							<Tooltip key={preset.key} label={name}>
								<ActionIcon
									aria-label={m['appearance.accentChoice']({ name }, options)}
									aria-pressed={selected}
									variant="light"
									size="md"
									radius="md"
									onClick={() => handleColorChange(preset.key)}
									style={
										{
											background: selected ? rgba(preset.color, 0.2) : 'transparent',
											border: `2px solid ${selected ? preset.color : 'transparent'}`,
											boxShadow: selected ? `0 0 0 1px ${rgba(preset.color, 0.18)}` : 'none',
											color: preset.color,
										} as CSSProperties
									}
								>
									{selected ? (
										<IconCheck size={14} color={preset.color} />
									) : (
										<ColorSwatch color={preset.color} size={14} withShadow={false} />
									)}
								</ActionIcon>
							</Tooltip>
						)
					})}
				</Group>
			</ScrollArea.Autosize>
		</Box>
	)

	if (compact) {
		return (
			<Popover position="bottom-end" offset={6} trapFocus opened={opened} onChange={setOpened}>
				<Tooltip label={appearanceLabel} openDelay={300} disabled={opened}>
					<Popover.Target>
						<ActionIcon
							size="sm"
							aria-label={appearanceLabel}
							onClick={() => setOpened((value) => !value)}
						>
							<IconPalette size={16} stroke={1.8} />
						</ActionIcon>
					</Popover.Target>
				</Tooltip>
				<Popover.Dropdown p="sm" w={292}>
					<Stack gap="sm">
						<Group justify="space-between" align="center">
							<Group gap="xs">
								<IconPalette size={16} stroke={1.8} style={{ opacity: 0.72 }} />
								<Text size="xs" fw={600}>
									{appearanceLabel}
								</Text>
							</Group>
							<ColorSwatch color={currentPreset.color} size={16} />
						</Group>

						{schemeControl}
						{accentPicker}
						<Divider />
						<Radio.Group
							size="xs"
							label={m['language.label']({}, options)}
							styles={{ label: { color: 'var(--mantine-color-dimmed)', fontWeight: 400 } }}
							value={locale}
							onChange={(value) => {
								if (isLocale(value)) setLocale(value)
							}}
						>
							<Group gap="md" mt={6}>
								{locales.map((choice) => (
									<Radio
										key={choice}
										value={choice}
										label={<span lang={choice}>{m['language.name']({}, { locale: choice })}</span>}
									/>
								))}
							</Group>
						</Radio.Group>
					</Stack>
				</Popover.Dropdown>
			</Popover>
		)
	}

	return (
		<Paper withBorder px="md" py="sm">
			<Stack gap="sm">
				<Group
					justify="space-between"
					align="center"
					onClick={() => setExpanded((value) => !value)}
					style={{ cursor: 'pointer' }}
				>
					<Group gap="xs">
						<IconPalette size={16} stroke={1.8} style={{ opacity: 0.72 }} />
						<Text size="xs" fw={600}>
							{appearanceLabel}
						</Text>
					</Group>
					<ColorSwatch color={currentPreset.color} size={16} />
				</Group>

				<Collapse expanded={expanded}>
					<Stack gap="sm" pt="xs">
						{schemeControl}
						{accentPicker}
					</Stack>
				</Collapse>
			</Stack>
		</Paper>
	)
}
