import { vi } from 'vitest'

export function prepareReactDom() {
	vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
	vi.stubGlobal('matchMedia', (query: string): MediaQueryList => ({
		matches: false,
		media: query,
		onchange: null,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent: () => false,
	}))
	vi.stubGlobal(
		'ResizeObserver',
		class implements ResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
	if (typeof Range !== 'undefined') {
		if (!Range.prototype.getClientRects) {
			Range.prototype.getClientRects = () =>
				({
					length: 1,
					item: () => new DOMRect(0, 0, 8, 16),
					[0]: new DOMRect(0, 0, 8, 16),
					[Symbol.iterator]: function* () {
						yield new DOMRect(0, 0, 8, 16)
					},
				}) as unknown as DOMRectList
		}
		if (!Range.prototype.getBoundingClientRect) {
			Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 8, 16)
		}
	}
}
