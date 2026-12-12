{
	"$schema": "https://market.pluxel.dev/schema/package.json",
	"name": "{{packageName}}",
	"description": {{json description}},
	"version": "0.1.0",
	"type": "module",
	"types": "./dist/index.d.mts",
	"packageManager": "pnpm@11.28.10",
	"exports": {
		".": {
			"@pluxel/hmr": "./src/{{pluginName}}.ts",
			"types": "./dist/index.d.mts",
			"import": "./dist/index.mjs",
			"default": "./dist/index.mjs"
		},
		"./control": {
			"types": "./dist/control/index.d.mts",
			"import": "./dist/control/index.mjs",
			"default": "./dist/control/index.mjs"
		},
		"./package.json": "./package.json"
	},
	"publishConfig": {
		"exports": {
			".": {
				"types": "./dist/index.d.mts",
				"import": "./dist/index.mjs",
				"default": "./dist/index.mjs"
			},
			"./control": {
				"types": "./dist/control/index.d.mts",
				"import": "./dist/control/index.mjs",
				"default": "./dist/control/index.mjs"
			},
			"./package.json": "./package.json"
		}
	},
	"engines": {
		"node": ">=24"
	},
	"files": [
		"dist",
		"!**/*.map"
	],
	"pluxel": {
		"artifactRoot": "dist",
		"nodeArtifacts": true,
		"workbenchArtifacts": true,
		"control": "./dist/control/manifest.json"
	},
	"scripts": {
		"setup": "pluxel workspace setup",
		"hooks:install": "hk install",
		"check": "pluxel lint && vp check",
		"fix": "pluxel lint --fix && vp check --fix",
		"verify": "vp run workspace:verify",
		"build": "vp run compile",
		"test": "vp run check-tests",
		"typecheck": "vp run check-types"
	},
	"dependencies": {
		"valibot": "catalog:"
	},
	"peerDependencies": {
		"@pluxel/core": "catalog:"
	},
	"devDependencies": {
		"@pluxel/agent-sdk": "catalog:",
		"@pluxel/cli": "catalog:",
		"@pluxel/core": "catalog:",
		"@pluxel/rolldown": "catalog:",
		"@pluxel/test": "catalog:",
		"typescript": "catalog:",
		"vite-plus": "catalog:",
		"vite": "catalog:",
		"vitest": "catalog:"
	}
}
