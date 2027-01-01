import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
	files: 'out/test/**/*.test.js',
	// the first test to load a parser can pass mocha's 2s default on a fresh install
	mocha: { timeout: 10000 },
});
