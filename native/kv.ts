import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

type Entry = { key: string; value: string; expiration?: number | null; metadata?: unknown };
const seconds = () => Math.floor(Date.now() / 1000);

export class OAuthStore {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS oauth_kv (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, expiration INTEGER, metadata TEXT
      ) WITHOUT ROWID;
    `);
  }

  async get(key: string, options?: "text" | "json" | { type?: "text" | "json" }) {
    const row = this.db.prepare("SELECT value FROM oauth_kv WHERE key = ? AND (expiration IS NULL OR expiration > ?)").get(key, seconds());
    if (!row) return null;
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? JSON.parse(String(row.value)) : String(row.value);
  }

  async put(key: string, value: string, options?: KVNamespacePutOptions) {
    this.write({
      key,
      value,
      expiration: options?.expirationTtl !== undefined ? seconds() + options.expirationTtl : options?.expiration,
      metadata: options?.metadata,
    });
  }

  async delete(key: string) {
    this.db.prepare("DELETE FROM oauth_kv WHERE key = ?").run(key);
  }

  async list(options: KVNamespaceListOptions = {}) {
    const prefix = options.prefix ?? "";
    const cursor = options.cursor ? Buffer.from(options.cursor, "base64url").toString() : "";
    const limit = Math.max(1, Math.min(1000, options.limit ?? 1000));
    const rows = this.db.prepare(`
      SELECT key, expiration, metadata FROM oauth_kv
      WHERE key > ? AND key >= ? AND substr(key, 1, length(?)) = ? AND (expiration IS NULL OR expiration > ?)
      ORDER BY key LIMIT ?
    `).all(cursor, prefix, prefix, prefix, seconds(), limit + 1);
    const keys = rows.slice(0, limit).map((row) => ({
      name: String(row.key),
      expiration: row.expiration === null ? undefined : Number(row.expiration),
      metadata: row.metadata === null ? undefined : JSON.parse(String(row.metadata)),
    }));
    return rows.length <= limit ? { keys, list_complete: true } : {
      keys,
      list_complete: false,
      cursor: Buffer.from(keys.at(-1)!.name).toString("base64url"),
    };
  }

  prune() {
    this.db.prepare("DELETE FROM oauth_kv WHERE expiration <= ?").run(seconds());
  }

  import(entries: unknown) {
    if (!Array.isArray(entries)) throw new Error("OAuth export must be a JSON array");
    const now = seconds();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM oauth_kv LIMIT 1").get()) throw new Error("OAuth store is not empty");
      const seen = new Set<string>();
      let expired = 0;
      for (const entry of entries as Entry[]) {
        if (!entry || typeof entry.key !== "string" || !entry.key || typeof entry.value !== "string" || seen.has(entry.key) ||
            (entry.expiration != null && !Number.isSafeInteger(entry.expiration))) throw new Error("Invalid or duplicate OAuth entry");
        seen.add(entry.key);
        if (entry.expiration != null && entry.expiration <= now) expired++;
        else this.write(entry);
      }
      const imported = Number(this.db.prepare("SELECT count(*) AS n FROM oauth_kv").get()!.n);
      if (imported + expired !== entries.length) throw new Error("OAuth entry count mismatch");
      this.db.exec("COMMIT");
      return { imported, expired };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  private write(entry: Entry) {
    this.db.prepare("INSERT OR REPLACE INTO oauth_kv (key, value, expiration, metadata) VALUES (?, ?, ?, ?)")
      .run(entry.key, entry.value, entry.expiration ?? null, JSON.stringify(entry.metadata) ?? null);
  }
}

export function runImportKv(args: string[]) {
  const [source, target, ...rest] = args;
  if (!source || !target || rest.length) {
    console.error("Usage: node native/kv.ts SOURCE TARGET");
    process.exitCode = 1;
  } else {
    let store: OAuthStore | undefined;
    try {
      const entries: unknown = JSON.parse(readFileSync(source, "utf8"));
      store = new OAuthStore(target);
      console.log(store.import(entries));
    } catch {
      console.error("OAuth import failed. Check the export format and use an empty OAuth store.");
      process.exitCode = 1;
    } finally {
      store?.close();
    }
  }
}

if (import.meta.main) runImportKv(process.argv.slice(2));
