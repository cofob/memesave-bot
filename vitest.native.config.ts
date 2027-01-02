import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./native/shims/cloudflare-workers.ts", import.meta.url).href) } },
  test: { include: ["native/test/**/*.test.ts"] },
});
