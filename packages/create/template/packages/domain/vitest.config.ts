import { defineConfig } from 'vitest/config'

export default defineConfig({
	resolve: {
		conditions: ['development', 'node', 'import', 'default'],
	},
	test: {
		include: ['tests/**/*.test.ts'],
		passWithNoTests: false,
	},
})
