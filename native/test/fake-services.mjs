import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const upstream = globalThis.fetch;
const fixture = process.env.MEMESAVE_TEST_FIXTURES;
let messageId = 100;

globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "api.telegram.org") {
    if (url.pathname.startsWith("/file/")) {
      const file = readFileSync(join(fixture, basename(url.pathname)));
      return new Response(file, { headers: { "Content-Type": "image/jpeg" } });
    }
    const method = url.pathname.split("/").at(-1)?.toLowerCase();
    let result = true;
    if (method === "getme") result = { id: 1, is_bot: true, first_name: "Meme Test", username: "memesave_test_bot" };
    if (method === "getfile") result = { file_id: "photo", file_unique_id: "test-photo", file_path: "photo.jpg" };
    if (method === "sendmessage" || method === "sendwidget" || method === "sendphoto") result = { message_id: messageId++ };
    return Response.json({ ok: true, result });
  }
  if (url.hostname === "openrouter.ai") {
    const data = await new Request(input, options).json();
    if (url.pathname.endsWith("/embeddings")) {
      const embedding = Array.from({ length: 1536 }, (_, idx) => idx === 0 ? 1 : 0);
      return Response.json({ data: data.input.map((_, index) => ({ index, embedding })), usage: { cost: 0 } });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const result = data.response_format?.json_schema?.name === "queries" ? { queries: ["fixture"] } : {
        title: "Native fixture meme", description: "A fixture", ocr_text: "fixture", tags: ["fixture"],
      };
      return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(result) } }], usage: { cost: 0 } });
    }
    throw new Error("Unexpected fake OpenRouter request");
  }
  if (url.hostname === "cdn.jsdelivr.net" && url.pathname.includes("/manrope")) {
    return new Response(readFileSync(new URL("../../analyze/fonts/Manrope-Medium.ttf", import.meta.url)));
  }
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("External network is disabled for this test");
  const block = join(fixture, "block-export");
  if (url.pathname.includes("/memes/") && input instanceof Request && input.method === "GET" && existsSync(block)) {
    const key = readFileSync(block, "utf8");
    if (url.pathname.endsWith("/" + key)) {
      writeFileSync(join(fixture, "export-paused"), "1");
      // The export child is reading actual media when the supervisor is stopped.
      while (existsSync(block)) await sleep(50, undefined, { signal: options?.signal });
    }
  }
  return upstream(input, options);
};
