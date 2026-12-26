import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["test/**/*.e2e.test.ts"], globalSetup: "test/test-copy.ts", maxWorkers: 2, maxConcurrency: 3 } });
