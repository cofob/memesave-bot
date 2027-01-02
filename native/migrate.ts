// Schema migrations and the import of a D1 database. Both use the table `d1_migrations` of Wrangler,
// so an imported database continues with the next migration.
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const files = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
const tables = (db: DatabaseSync) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name")
    .all()
    .map((row) => row.name as string);
const count = (db: DatabaseSync, table: string) => db.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get()!.n as number;

export function migrate(db: DatabaseSync, dir: string) {
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  const known = files(dir);
  const done = new Set(db.prepare("SELECT name FROM d1_migrations").all().map((row) => row.name as string));
  const unknown = [...done].filter((name) => !known.includes(name));
  if (unknown.length) throw new Error(`The database is from a newer version: ${unknown.join(", ")}`);
  for (const name of known) {
    if (done.has(name)) continue;
    db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
    try {
      db.exec(readFileSync(join(dir, name), "utf8"));
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`Migration ${name} failed`, { cause: error });
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

/**
 * Creates the database `target` from a D1 export: a SQLite file, or the SQL of `wrangler d1 export`.
 * It never changes an existing database. The target appears only after all checks pass.
 */
export function importD1(source: string, target: string, dir: string) {
  for (const path of [target, `${target}-wal`]) if (existsSync(path)) throw new Error(`${path} already exists`);
  const temporary = `${target}.import-${randomUUID()}`;
  const isSqlite = readFileSync(source).subarray(0, 15).toString() === "SQLite format 3";
  const before: Record<string, number> = {};
  if (isSqlite) {
    const from = new DatabaseSync(source, { readOnly: true });
    for (const table of tables(from)) before[table] = count(from, table);
    from.prepare("VACUUM INTO ?").run(temporary);
    from.close();
  }
  const open = () => new DatabaseSync(temporary, { enableForeignKeyConstraints: false, enableDoubleQuotedStringLiterals: true, defensive: false });
  let db = open();
  try {
    if (!isSqlite) {
      db.exec(readFileSync(source, "utf8"));
      // A dump with virtual tables writes to sqlite_schema. Only a new connection reads it.
      db.close();
      db = open();
      for (const table of tables(db)) before[table] = count(db, table);
    }
    if (!before.d1_migrations) throw new Error("The export has no d1_migrations table");
    migrate(db, dir);
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check);
    if (integrity.join() !== "ok") throw new Error(`Integrity check failed: ${integrity.slice(0, 5).join("; ")}`);
    const broken = db.prepare("PRAGMA foreign_key_check").all();
    if (broken.length) throw new Error(`${broken.length} rows break foreign keys, the first is in ${broken[0].table}`);
    const after = Object.fromEntries(tables(db).map((table) => [table, count(db, table)]));
    const report = Object.keys(before).map((table) => ({ table, source: before[table], imported: after[table] ?? 0 }));
    const wrong = report.filter((row) => row.table !== "d1_migrations" && row.source !== row.imported);
    if (wrong.length) throw new Error(`Row counts differ: ${JSON.stringify(wrong)}`);
    db.close();
    linkSync(temporary, target); // unlike a rename, this fails if another import was faster
    return report;
  } finally {
    if (db.isOpen) db.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(temporary + suffix, { force: true });
  }
}
