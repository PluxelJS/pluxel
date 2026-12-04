import { definePluxelVitestConfig } from '@pluxel/test/vitest'

export default definePluxelVitestConfig({
	pluxel: { include: ['src/**/*.{ts,tsx}', 'tests/**/*.{ts,tsx}', 'bench/deployment.bench.ts'] },
	oxc: { decorator: { legacy: true } },
})
