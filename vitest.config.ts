import { defineConfig } from "vitest/config";

// The suite talks to a real Postgres and hashes passwords; with every file running in parallel a
// single test can pass vitest's 5-second default. These limits leave room for that without
// hiding a hang.
export default defineConfig({
	test: {
		testTimeout: 15_000,
		hookTimeout: 30_000,
	},
});
