import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["native/test/**/*.test.ts"] },
});
