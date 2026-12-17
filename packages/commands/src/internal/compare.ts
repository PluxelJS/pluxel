/** Locale-independent ordering for stable catalogs, snapshots, and generated docs. */
export function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** Manifest groups are contiguous even when peers share a prefix (foo, foo-bar). */
export function comparePaths(a: string, b: string): number {
	const left = a.split('.')
	const right = b.split('.')
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const order = compareStrings(left[i]!, right[i]!)
		if (order !== 0) return order
	}
	return left.length - right.length
}
