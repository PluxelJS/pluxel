// DebugValues.tsx
import { Paper, Tabs } from '@mantine/core'
import type { ReactElement } from 'react'
import { useFormTexts } from '../internal/formTexts'

export function DebugValues({ formValues }: { formValues: any }): ReactElement {
	const { values, errorMap, errors } = formValues
	const texts = useFormTexts()

	return (
		<Tabs defaultValue="values" variant="pills">
			<Tabs.List mb="xs">
				<Tabs.Tab value="values">{texts.debug.valuesTab}</Tabs.Tab>
				<Tabs.Tab value="errors">{texts.debug.errorsTab}</Tabs.Tab>
			</Tabs.List>

			<Tabs.Panel value="values">
				<Paper
					component="pre"
					withBorder
					radius="sm"
					p="sm"
					style={{
						fontSize: '12px',
						margin: 0,
						whiteSpace: 'pre-wrap',
					}}
				>
					<code>{JSON.stringify(values, null, 2)}</code>
				</Paper>
			</Tabs.Panel>

			<Tabs.Panel value="errors">
				<Paper
					component="pre"
					withBorder
					radius="sm"
					p="sm"
					style={{
						fontSize: '12px',
						margin: 0,
						whiteSpace: 'pre-wrap',
					}}
				>
					<code>
						{JSON.stringify(
							{
								errorMap,
								errors,
							},
							null,
							2,
						)}
					</code>
				</Paper>
			</Tabs.Panel>
		</Tabs>
	)
}
