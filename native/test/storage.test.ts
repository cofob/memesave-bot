import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OAuthStore } from "../kv";
import { JOBS_QUEUE, SqliteQueue, UPLOADS_QUEUE } from "../queue";
import { S3Bucket } from "../s3";
import { Qdrant, importVectors } from "../qdrant";
import { checkObjects, sourceInventory } from "../check-objects";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memesave-storage-"));
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

it("imports OAuth grants and paginates without expired grants", async () => {
  const kv = new OAuthStore(join(dir, "oauth.sqlite"));
  try {
    expect(kv.import([{ key: "grant:old", value: "{}", expiration: 1 }, { key: "grant:a", value: '{"a":1}' }])).toEqual({ imported: 1, expired: 1 });
    await kv.put("grant:b", "2", { expirationTtl: 600, metadata: { id: 2 } });
    await kv.put("token:x", "{}");
    const page = await kv.list({ prefix: "grant:", limit: 1 });
    expect(page.keys.map((k) => k.name)).toEqual(["grant:a"]);
    expect((await kv.list({ prefix: "grant:", cursor: page.cursor })).keys).toMatchObject([{ name: "grant:b", metadata: { id: 2 } }]);
    expect(await kv.get("grant:a", { type: "json" })).toEqual({ a: 1 });
    expect(await kv.get("grant:old")).toBeNull();
    expect(() => kv.import([])).toThrow("not empty");
    await kv.delete("grant:a");
    expect(await kv.get("grant:a")).toBeNull();
  } finally {
    kv.close();
  }
});

it("persists delays, retries, successful acks and crash recovery", async () => {
  const path = join(dir, "queue.sqlite");
  let store = new SqliteQueue(path);
  const binding = store.binding<string>(JOBS_QUEUE);
  await binding.sendBatch([{ body: "first" }, { body: "later", delaySeconds: 43200 }]);
  store.close();
  const raw = new DatabaseSync(path);
  raw.exec("UPDATE queue SET running = 1, attempts = 1 WHERE due <= unixepoch() * 1000 + 1000");
  raw.close();
  store = new SqliteQueue(path);
  const calls: number[] = [];
  try {
    store.start(({ messages }) => {
      for (const msg of messages) {
        expect(msg.body).toBe("first");
        calls.push(msg.attempts);
        if (msg.attempts === 2) msg.retry();
        else msg.ack();
      }
    });
    await vi.waitFor(() => expect(calls).toEqual([2, 3]));
    expect((await store.binding(JOBS_QUEUE).metrics()).backlogCount).toBe(1);
  } finally {
    await store.stop();
    store.close();
  }
});

it("dead-letters a message that stopped the process on its last attempt", async () => {
  const path = join(dir, "queue.sqlite");
  const first = new SqliteQueue(path);
  await first.binding<string>(UPLOADS_QUEUE).send("poison");
  first.close();
  const raw = new DatabaseSync(path);
  try {
    raw.exec("UPDATE queue SET running = 1, attempts = 11");
    new SqliteQueue(path).close();
    expect(raw.prepare("SELECT queue, running FROM queue").get()).toEqual({ queue: "memesave-tgupload-dlq", running: 0 });
  } finally { raw.close(); }
});

it("dead-letters exhausted jobs and drains a running delivery before stopping", async () => {
  const path = join(dir, "queue.sqlite");
  const store = new SqliteQueue(path);
  let unblock!: () => void;
  let entered = false;
  const waiting = new Promise<void>((resolve) => { unblock = resolve; });
  try {
    await store.binding(JOBS_QUEUE).send("retry");
    store.start(async ({ messages }) => {
      for (const msg of messages) {
        if (msg.attempts === 11) {
          entered = true;
          await waiting;
        }
        msg.retry();
      }
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    let stopped = false;
    const stop = store.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    unblock();
    await stop;
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      expect(raw.prepare("SELECT queue, attempts FROM queue").get()).toEqual({ queue: "memesave-dlq", attempts: 11 });
    } finally { raw.close(); }
  } finally {
    unblock();
    await store.stop();
    store.close();
  }
});

const s3 = (transport: typeof fetch) => new S3Bucket({
  endpoint: "https://s3.example.test", bucket: "memes", region: "us-east-1", accessKeyId: "test", secretAccessKey: "test",
}, transport);

it("uses signed path-style S3 and preserves keys through multipart, listing and range reads", async () => {
  const calls: Request[] = [];
  const bucket = s3(vi.fn(async (input) => {
    const req = input as Request;
    calls.push(req);
    expect(req.headers.has("Authorization")).toBe(true);
    const url = new URL(req.url);
    if (url.searchParams.has("uploads")) return new Response("<InitiateMultipartUploadResult><UploadId>id&amp;x</UploadId></InitiateMultipartUploadResult>");
    if (url.searchParams.has("partNumber")) {
      expect(await req.text()).toBe("data");
      expect(req.headers.get("Content-Length")).toBe("4");
      return new Response(null, { headers: { ETag: '"part"' } });
    }
    if (url.searchParams.has("uploadId")) {
      expect(await req.text()).toContain('<ETag>"part"</ETag>');
      return new Response("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
    }
    if (url.searchParams.has("list-type")) return new Response("<ListBucketResult><EncodingType>url</EncodingType><Contents><Key>tmp%2Fa%26b</Key><Size>4</Size></Contents></ListBucketResult>");
    expect(req.headers.get("Range")).toBe("bytes=1-2");
    return new Response("at", { status: 206, headers: { "Content-Range": "bytes 1-2/4" } });
  }) as typeof fetch);
  const key = "tmp/a&b";
  const upload = await bucket.createMultipartUpload(key);
  expect(upload.uploadId).toBe("id&x");
  expect(calls[0].url).toContain("/memes/tmp/a%26b");
  await upload.complete([await upload.uploadPart(1, new Blob(["data"]).stream())]);
  expect((await bucket.list()).objects[0].key).toBe(key);
  const object = await bucket.get(key, "bytes=1-2");
  expect(object?.range).toBe("bytes 1-2/4");
  expect(await object?.text()).toBe("at");
  expect(new URL(await bucket.presign(key, 60)).searchParams.has("X-Amz-Signature")).toBe(true);
});

it("expires only old tmp objects and tmp multipart uploads", async () => {
  const old = "2000-01-01T00:00:00Z";
  const fresh = new Date().toISOString();
  const checked: string[] = [];
  const bucket = s3(vi.fn(async (input) => {
    const req = input as Request;
    if (req.method === "DELETE") {
      checked.push(new URL(req.url).pathname);
      return new Response(null, { status: 204 });
    }
    if (req.method === "POST") {
      checked.push(await req.text());
      return new Response("<DeleteResult/>");
    }
    const items = [["tmp/old", old], ["tmp/fresh", fresh], ["keep/old", old]];
    if (new URL(req.url).searchParams.has("uploads")) return new Response(`<ListMultipartUploadsResult>${items.map(([key, time]) =>
      `<Upload><Key>${key}</Key><UploadId>old</UploadId><Initiated>${time}</Initiated></Upload>`).join("")}</ListMultipartUploadsResult>`);
    return new Response(`<ListBucketResult>${items.map(([key, time]) => `<Contents><Key>${key}</Key><LastModified>${time}</LastModified></Contents>`).join("")}</ListBucketResult>`);
  }) as typeof fetch);
  await bucket.expireTemporary();
  expect(checked).toEqual(["<Delete><Object><Key>tmp/old</Key></Object><Quiet>true</Quiet></Delete>", "/memes/tmp/old"]);
});

it("checks permanent keys, sizes and supplied hashes from the database", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE memes(r2_file, file_size, sha256, r2_preview);
      CREATE TABLE posts(audio_r2, clip_r2);
      CREATE TABLE analysis_shares(id);
      CREATE TABLE exports(id, size, status);
      CREATE TABLE zip_imports(id, status);
      CREATE TABLE analyses(id, status);
      INSERT INTO exports VALUES ('expired', 3, 'done');
      INSERT INTO posts VALUES ('absent', 'absent-source');
    `);
    db.prepare("INSERT INTO memes VALUES ('video', 4, ?, NULL), ('wrong-size', 2, NULL, NULL), ('wrong-hash', 4, ?, NULL)")
      .run(createHash("sha256").update("data").digest("hex"), "f".repeat(64));
    const bucket = s3(vi.fn(async (input) => {
      const req = input as Request;
      if (!new URL(req.url).searchParams.has("list-type")) return new Response("data");
      return new Response(`<ListBucketResult>${["video", "extra", "wrong-size", "wrong-hash", "absent-source"].map((key) =>
        `<Contents><Key>${key}</Key><Size>4</Size></Contents>`).join("")}</ListBucketResult>`);
    }) as typeof fetch);
    const inventory = sourceInventory([
      { Path: "video", Size: 4 }, { Path: "wrong-size", Size: 3 }, { Path: "wrong-hash", Size: 4 },
      { Path: "absent", Size: 2 }, { Path: "source-only", Size: 1 },
    ]);
    expect(await checkObjects(db, bucket, inventory)).toEqual({
      referenced: 6, listed: 5, expired: 1, missing: ["absent", "source-only"], missingSource: ["absent-source"],
      extra: ["extra"], wrongSize: ["wrong-size"], wrongHash: ["wrong-hash"],
    });
  } finally { db.close(); }
});

it("streams vectors, preserves IDs and metadata, and sends a namespace filter", async () => {
  const points = new Map();
  const stored = { id: "meme:i", namespace: "u123", values: Array.from({ length: 1536 }, (_, i) => Number(i === 1)), metadata: { kind: "photo" } };
  const path = join(dir, "vectors.ndjson");
  writeFileSync(path, JSON.stringify(stored) + "\n");
  const transport = vi.fn(async (url, init) => {
    if (init?.method === "GET") return new Response(null, { status: 404 });
    const data = JSON.parse(String(init?.body));
    let result: unknown = true;
    if (String(url).endsWith("/points?wait=true")) {
      for (const p of data.points) points.set(p.id, p);
      result = { operation_id: 1 };
    }
    if (String(url).endsWith("/points/count")) result = { count: points.size };
    if (String(url).endsWith("/points")) result = data.ids.map((id: string) => points.get(id)).filter(Boolean);
    if (String(url).endsWith("/points/query")) {
      expect(data.filter.must).toEqual([{ key: "namespace", match: { value: "u123" } }]);
      result = { points: [...points.values()].map((p) => ({ ...p, score: 0.9 })) };
    }
    if (String(url).includes("/points/delete")) {
      for (const id of data.points) points.delete(id);
      result = { operation_id: 2 };
    }
    return Response.json({ result, status: "ok" });
  }) as typeof fetch;
  const q = new Qdrant({ url: "http://qdrant.test", collection: "memes" }, transport);
  expect(await importVectors(q, path)).toEqual({ imported: 1, sampled: 1 });
  expect((await q.query(stored.values, { namespace: "u123", returnMetadata: "none" })).matches).toEqual([{ id: stored.id, namespace: "u123", score: 0.9 }]);
  await q.deleteByIds([stored.id]);
  expect(await q.getByIds([stored.id])).toEqual([]);
});
