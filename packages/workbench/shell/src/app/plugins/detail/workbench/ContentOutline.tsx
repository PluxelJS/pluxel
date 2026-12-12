import { m } from '#i18n/messages'
import { useEffect, useState, type RefObject } from 'react'
import { useOptionalAppLocale } from '../../../frames/AppLocaleProvider'
import { OutlineNavigator } from './OutlineNavigator'
import type { OutlineAnchor } from './outline'

/** Read rendered heading text, including inline formatting, within this document only. */
export function ContentOutline({ hostRef }: { hostRef: RefObject<HTMLDivElement | null> }) {
	const locale = useOptionalAppLocale()
	const opts = { locale }
	const [anchors, setAnchors] = useState<OutlineAnchor[]>([])
	const [activeId, setActiveId] = useState<string | null>(null)

	useEffect((): (() => void) | undefined => {
		const host = hostRef.current
		if (!host) return undefined
		let frame = 0
		const updateActive = () => {
			const top = host.getBoundingClientRect().top + 32
			const headings = Array.from(
				host.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]'),
			)
			const atBottom =
				host.scrollHeight > host.clientHeight + 4 &&
				host.scrollTop + host.clientHeight >= host.scrollHeight - 4
			if (atBottom && headings.length > 0) {
				setActiveId(headings.at(-1)!.id)
				return
			}
			let current = headings[0]
			for (const heading of headings) {
				if (heading.getBoundingClientRect().top > top) break
				current = heading
			}
			setActiveId(current?.id ?? null)
		}
		const scan = () => {
			setAnchors(
				Array.from(
					host.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]'),
					(heading) => ({
						id: heading.id,
						label: heading.textContent?.trim() || heading.id,
						depth: Number(heading.tagName.slice(1)),
					}),
				),
			)
			updateActive()
		}
		const onScroll = () => {
			cancelAnimationFrame(frame)
			frame = requestAnimationFrame(updateActive)
		}
		scan()
		const observer = new MutationObserver(scan)
		observer.observe(host, { childList: true, subtree: true, characterData: true })
		host.addEventListener('scroll', onScroll, { passive: true })
		return () => {
			observer.disconnect()
			host.removeEventListener('scroll', onScroll)
			cancelAnimationFrame(frame)
		}
	}, [hostRef])

	if (anchors.length === 0) return null
	return (
		<aside className="plx-documentOutline">
			<OutlineNavigator
				anchors={anchors}
				activeId={activeId}
				placeholder={m['content.outlineSearchPlaceholder']({}, opts)}
				emptyLabel={m['content.outlineEmpty']({}, opts)}
				onSelect={(id) => {
					const host = hostRef.current
					const heading = Array.from(
						host?.querySelectorAll<HTMLElement>('h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]') ?? [],
					).find((candidate) => candidate.id === id)
					if (!host || !heading) return
					const reducedMotion =
						typeof window !== 'undefined' &&
						window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
					host.scrollTo({
						top:
							host.scrollTop +
							heading.getBoundingClientRect().top -
							host.getBoundingClientRect().top -
							24,
						behavior: reducedMotion ? 'auto' : 'smooth',
					})
					heading.focus({ preventScroll: true })
					setActiveId(id)
				}}
			/>
		</aside>
	)
}
