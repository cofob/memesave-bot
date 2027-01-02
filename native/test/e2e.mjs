import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomInt } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { importDatabase } from "../import-d1.ts";
import { OAuthStore } from "../kv.ts";
import { AwsClient } from "aws4fetch";
import { s3Options } from "../s3.ts";
import { Qdrant, qdrantOptions } from "../qdrant.ts";

for (const name of ["QDRANT_URL", "S3_ENDPOINT"]) {
  const url = new URL(process.env[name]);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), `${name} must be an isolated loopback service`);
}
const dir = mkdtempSync(join(tmpdir(), "memesave-e2e-"));
const secret = "local-e2e";
const uid = randomInt(2 ** 36, 2 ** 47);
const origin = "https://memesave.test";
const hook = "webhook-test";
const signature = (input) => createHmac("sha256", `media|${secret}`).update(input).digest("base64url");
const expiry = Math.round(Date.now() / 1000) + 3600;
const session = { Cookie: `session=${uid}.${expiry}.${signature(`session|${uid}|${expiry}`)}` };
const fake = import.meta.resolve("./fake-services.mjs");
let child;
let ws;
let url;

async function eventually(fn, label, timeout = 20_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await sleep(100);
  }
  throw new Error(label);
}

const get = (path, init = {}) => fetch(url + path, { ...init, signal: AbortSignal.timeout(10_000) });
const api = async (path, init = {}) => {
  const res = await get("/app/api/" + path, { ...init, headers: { ...session, ...init.headers } });
  assert.equal(res.ok, true, `${path}: HTTP ${res.status}`);
  return res.json();
};

const database = (name = "memesave.sqlite") => new DatabaseSync(join(dir, name), { readOnly: true });

async function start(readOnly = false) {
  child = spawn(process.execPath, ["--import", fake, "dist/native.mjs"], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", PUBLIC_URL: origin, STATE_DIR: dir,
      ADMIN_ID: String(uid), BOT_TOKEN: "1:localtest", WEBHOOK_SECRET: hook, OPENROUTER_API_KEY: "localtest",
      ENCRYPTION_KEY: secret, TG_CLIENT_SECRET: "localtest", SCRAPER_URL: "http://127.0.0.1:1",
      SCRAPER_API_KEY: "localtest", READ_ONLY: readOnly ? "1" : "", MEMESAVE_TEST_FIXTURES: dir },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const port = await Promise.race([
    new Promise((resolve) => lines.on("line", (line) => {
      const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(line);
      if (match) resolve(match[1]);
    })),
    once(child, "exit").then(([code]) => { throw new Error(`Native server exited during startup: ${code}`); }),
    sleep(20_000, undefined, { ref: false }).then(() => { throw new Error("Native startup timed out"); }),
  ]);
  url = `http://127.0.0.1:${port}`;
  assert.equal((await get("/healthz")).status, 200);
}

async function stop() {
  const instance = child;
  if (!instance || instance.exitCode !== null || instance.signalCode !== null) return;
  const exited = once(instance, "exit");
  const timeout = setTimeout(() => instance.kill("SIGKILL"), 20_000);
  instance.kill("SIGTERM");
  try { assert.deepEqual(await exited, [0, null]); }
  finally { clearTimeout(timeout); }
}

try {
  const s3 = s3Options(process.env);
  const aws = new AwsClient({ ...s3, service: "s3" });
  const bucket = s3.endpoint.replace(/\/$/, "") + "/" + encodeURIComponent(s3.bucket);
  const head = await fetch(await aws.sign(bucket, { method: "HEAD" }), { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (head.status === 404) {
    const created = await fetch(await aws.sign(bucket, { method: "PUT" }), { redirect: "error", signal: AbortSignal.timeout(10_000) });
    assert.equal(created.ok, true, `S3 CreateBucket: HTTP ${created.status}`);
  } else assert.equal(head.ok, true, `S3 HeadBucket: HTTP ${head.status}`);

  if (process.env.E2E_D1) importDatabase(resolve(process.env.E2E_D1), join(dir, "memesave.sqlite"));
  if (process.env.E2E_KV) {
    const store = new OAuthStore(join(dir, "oauth.sqlite"));
    try { store.import(JSON.parse(readFileSync(process.env.E2E_KV, "utf8"))); }
    finally { store.close(); }
  }
  execFileSync("ffmpeg", ["-v", "error", "-filter_threads", "1", "-f", "lavfi", "-i", "color=c=red:s=64x64",
    "-frames:v", "1", "-threads", "1", join(dir, "photo.jpg")]);
  execFileSync("ffmpeg", ["-v", "error", "-filter_threads", "1", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=1",
    "-c:v", "libx264", "-threads", "1", join(dir, "clip.mp4")]);

  await start();
  const home = await get("/");
  assert.match(await home.text(), /<html|<!doctype html/i);
  const assetUrl = /src="(\/assets\/[^"]+)"/.exec(await (await get("/")).text())?.[1];
  assert.ok(assetUrl);
  const asset = await get(assetUrl, { method: "HEAD" });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type"), /javascript/);
  const openapi = await get("/openapi.json", { headers: { "X-Forwarded-Host": "forged.test", Host: "forged.test" } });
  assert.equal((await openapi.json()).servers[0].url, origin + "/app/api");
  assert.equal((await get("/.well-known/oauth-authorization-server")).status, 200);

  const image = readFileSync(join(dir, "photo.jpg"));
  const from = { id: uid, first_name: "Test", is_bot: false, language_code: "en" };
  const msg = { update_id: 1, message: { message_id: 1, from, chat: { id: uid, type: "private" }, date: Math.floor(Date.now() / 1000),
    caption: "fixture", photo: [{ file_id: "photo", file_unique_id: "e2e-photo", file_size: image.length, height: 64, width: 64 }] } };
  const update = () => get("/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": hook },
    body: JSON.stringify(msg) });
  assert.equal((await update()).status, 200);

  const fixture = await eventually(async () => {
    const result = await api("search?q=fixture&mode=fts");
    return result.items.find((meme) => meme.status === "ready");
  }, "Photo did not reach ready state");
  const vecs = await new Qdrant(qdrantOptions(process.env)).getByIds([`${fixture.id}:i`, `${fixture.id}:t`]);
  assert.equal(vecs.length, 2);
  assert.equal(vecs[0].namespace, `u${uid}`);
  assert.ok((await api("search?q=fixture&mode=fast")).items.some((item) => item.id === fixture.id));
  const read = (path) => get(new URL(path, origin).pathname + new URL(path, origin).search);
  const relativeLive = (await api("live")).url;
  ws = new WebSocket(url.replace("http:", "ws:") + relativeLive);
  await Promise.race([once(ws, "open"), sleep(5000, undefined, { ref: false }).then(() => { throw new Error("WebSocket upgrade timed out"); })]);
  const events = [];
  ws.addEventListener("message", (event) => {
    if (event.data !== "pong") events.push(JSON.parse(event.data));
  });
  ws.send("ping");
  assert.equal((await once(ws, "message"))[0].data, "pong");
  console.log("HTTP pages, Telegram photo, both embeddings, FTS, hybrid search and WebSocket passed");

  const form = new FormData();
  const video = readFileSync(join(dir, "clip.mp4"));
  form.set("file", new File([video], "clip.mp4", { type: "video/mp4" }));
  form.set("caption", "video fixture");
  const uploaded = await api("upload", { method: "POST", body: form });
  const preview = await eventually(() => {
    const db = database();
    try { return db.prepare("SELECT r2_preview, width FROM memes WHERE id = ? AND status = 'ready' AND r2_preview IS NOT NULL").get(uploaded.id); }
    finally { db.close(); }
  }, "Video did not get a thumbnail");
  assert.equal(preview.width, 64);
  await eventually(() => events.some((event) => event.id === uploaded.id), "WebSocket did not receive a meme event");
  const view = await api(`memes/${uploaded.id}`);
  const mediaURL = new URL(view.file, origin);
  const range = await get(mediaURL.pathname + mediaURL.search, { headers: { Range: "bytes=0-15" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("Content-Range"), `bytes 0-15/${video.length}`);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), video.subarray(0, 16));
  const share = await api(`memes/${uploaded.id}/link`, { method: "POST" });
  const publicFile = new URL(share.file, origin);
  assert.equal((await get(publicFile.pathname, { headers: { Range: "bytes=0-15" } })).status, 206);
  const sharePage = new URL(share.page, origin);
  assert.equal((await get(sharePage.pathname)).status, 200);
  const og = await get(sharePage.pathname + "/og.png");
  assert.equal(og.status, 200);
  assert.equal(og.headers.get("Content-Type"), "image/png");
  const png = Buffer.from(await og.arrayBuffer());
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  console.log("Video upload, Go thumbnail, WebSocket events and HTTP byte ranges passed");

  const s3Key = (() => {
    const db = database();
    try { return db.prepare("SELECT r2_file FROM memes WHERE id = ?").get(fixture.id).r2_file; }
    finally { db.close(); }
  })();
  writeFileSync(join(dir, "block-export"), s3Key);
  const { id } = await api("export", { method: "POST" });
  await eventually(() => existsSync(join(dir, "export-paused")), "Export did not start reading media");
  await stop();
  rmSync(join(dir, "block-export"));
  await start();
  const exported = await eventually(async () => {
    const result = await api("export");
    if (result?.status === "failed") throw new Error(`Export failed: ${result.error}`);
    return result?.status === "done" ? result : null;
  }, "Export did not finish after restart", 40_000);
  assert.equal(exported.id, id);
  const zip = await read(exported.url);
  assert.equal(zip.status, 200);
  assert.deepEqual(Buffer.from((await zip.arrayBuffer()).slice(0, 4)), Buffer.from([0x50, 0x4b, 3, 4]));
  console.log("SIGTERM during export, restart, resume and ZIP download passed");

  await stop();
  await start(true);
  const frozen = await update();
  assert.equal(frozen.status, 503);
  assert.equal(frozen.headers.get("Retry-After"), "60");
  assert.ok((await api("search?q=fixture&mode=fts")).items.some((item) => item.id === fixture.id));
  console.log("Read-only restart serves reads and retries Telegram writes");
} finally {
  ws?.close();
  rmSync(join(dir, "block-export"), { force: true });
  try { await stop(); } finally { rmSync(dir, { force: true, recursive: true }); }
}
