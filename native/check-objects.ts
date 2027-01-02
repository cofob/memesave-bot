import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { S3Bucket, s3Options } from "./s3.ts";

type Reference = { key: string; size: number | null; sha256: string | null };
type Inventory = Pick<S3Bucket, "get" | "list">;
const references = (db: DatabaseSync) => db.prepare(`
  SELECT r2_file AS key, file_size AS size, NULLIF(sha256, '') AS sha256 FROM memes WHERE r2_file <> ''
  UNION ALL SELECT r2_preview, NULL, NULL FROM memes WHERE r2_preview <> ''
  UNION ALL SELECT audio_r2, NULL, NULL FROM posts WHERE audio_r2 <> ''
  UNION ALL SELECT clip_r2, NULL, NULL FROM posts WHERE clip_r2 <> ''
  UNION ALL SELECT 'share/analysis/' || id || '.json', NULL, NULL FROM analysis_shares
  UNION ALL SELECT 'tmp/export/' || id || '.zip', size, NULL FROM exports WHERE status = 'done'
  UNION ALL SELECT 'tmp/zip/' || id || '.zip', NULL, NULL FROM zip_imports WHERE status = 'running'
  UNION ALL SELECT 'tmp/analysis/' || id || '.json', NULL, NULL FROM analyses WHERE status = 'done'
`).all() as Reference[];

export function sourceInventory(input: unknown) {
  if (!Array.isArray(input)) throw new Error("Expected an rclone lsjson object inventory");
  const sizes = new Map<string, number>();
  for (const entry of input) {
    if (!entry || typeof entry.Path !== "string" || !entry.Path || !Number.isSafeInteger(entry.Size) || entry.Size < 0 || sizes.has(entry.Path)) {
      throw new Error("Invalid or duplicate entry in the source object inventory");
    }
    sizes.set(entry.Path, entry.Size);
  }
  return sizes;
}

export async function checkObjects(db: DatabaseSync, bucket: Inventory, source: ReadonlyMap<string, number>) {
  const keys = new Map<string, { sizes: Set<number>; hashes: Set<string> }>();
  for (const { key, size, sha256 } of references(db)) {
    const expected = keys.get(key) ?? { sizes: new Set<number>(), hashes: new Set<string>() };
    if (size !== null) expected.sizes.add(size);
    if (sha256 !== null) expected.hashes.add(sha256);
    keys.set(key, expected);
  }

  const extra: string[] = [];
  const wrongSize: string[] = [];
  const wrongHash: string[] = [];
  const hashes: { key: string; hash: string }[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor });
    for (const { key, size } of page.objects) {
      seen.add(key);
      const expected = keys.get(key);
      if (!expected) extra.push(key);
      const sourceSize = source.get(key);
      if ((sourceSize !== undefined && size !== sourceSize) || (expected && [...expected.sizes].some((n) => size !== n))) {
        wrongSize.push(key);
      }
      if (!expected) continue;
      if (expected.hashes.size === 1) hashes.push({ key, hash: expected.hashes.values().next().value! });
      if (expected.hashes.size > 1) wrongHash.push(key);
    }
    cursor = page.cursor;
  } while (cursor);

  const missing: string[] = [];
  const missingSource = [...keys.keys()].filter((key) => !key.startsWith("tmp/") && !source.has(key));
  let expired = 0;
  for (const key of new Set([...keys.keys(), ...source.keys()])) {
    if (seen.has(key)) continue;
    if (key.startsWith("tmp/")) expired++;
    else missing.push(key);
  }

  // An S3 ETag is not a SHA-256 digest, especially for multipart uploads.
  let index = 0;
  const verify = async () => {
    while (index < hashes.length) {
      const { key, hash } = hashes[index++];
      const obj = await bucket.get(key);
      if (!obj) {
        if (key.startsWith("tmp/")) expired++;
        else missing.push(key);
        continue;
      }
      const digest = createHash("sha256");
      for await (const chunk of obj.body) digest.update(chunk);
      if (digest.digest("hex") !== hash.toLowerCase()) wrongHash.push(key);
    }
  };
  await Promise.all(Array.from({ length: 6 }, verify));
  return { referenced: keys.size, listed: seen.size, expired, missing, missingSource, extra, wrongSize, wrongHash };
}

export async function runCheckObjects(args: string[]) {
  let db: DatabaseSync | undefined;
  try {
    const [database, inventory, detail, ...rest] = args;
    if (!database || !inventory || rest.length) throw new Error("Usage: node native/check-objects.ts DATABASE R2_LIST.json [PRIVATE_REPORT.json]");
    const source = sourceInventory(JSON.parse(readFileSync(inventory, "utf8")));
    db = new DatabaseSync(database, { readOnly: true });
    const report = await checkObjects(db, new S3Bucket(s3Options(process.env)), source);
    if (detail) writeFileSync(detail, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(Object.fromEntries(Object.entries(report).map(([k, v]) => [k, Array.isArray(v) ? v.length : v])));
    if (report.missing.length || report.missingSource.length || report.wrongSize.length || report.wrongHash.length) process.exitCode = 1;
  } catch (error) {
    console.error("Object check failed:", error instanceof SyntaxError ? "Invalid inventory JSON" : (error as Error).message);
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

if (import.meta.main) await runCheckObjects(process.argv.slice(2));
