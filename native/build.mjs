import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const resolve = createRequire(import.meta.url).resolve;
const native = (path) => fileURLToPath(new URL(path, import.meta.url));

// The OAuth library consults Cloudflare's compatibility flag before it fetches client metadata.
// Route every fetch in that module through the DNS-pinning guard before advertising the flag.
const bindings = {
  name: "native-bindings",
  setup(builder) {
    builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: native("./shims/cloudflare-workers.ts") }));
    builder.onResolve({ filter: /^grammy$/ }, () => ({ path: resolve("grammy/web") }));
    builder.onLoad({ filter: /workers-oauth-provider\/dist\/oauth-provider\.js$/ }, async ({ path }) => ({
      loader: "js",
      contents: `import { publicFetch as fetch } from ${JSON.stringify(native("./public-fetch.ts"))};\nconst Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };\n` + await readFile(path, "utf8"),
    }));
  },
};

await build({
  entryPoints: [native("./main.ts")],
  outfile: native("../dist/native.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node26",
  plugins: [bindings],
  loader: { ".wasm": "binary" },
  define: { "import.meta.main": "false" },
  banner: { js: 'import { createRequire as __nativeCreateRequire } from "node:module"; const require = __nativeCreateRequire(import.meta.url);' },
  external: ["bufferutil", "utf-8-validate"],
});
