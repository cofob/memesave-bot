import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { importDatabase } from "../import-d1";
import { migrate } from "../migrate";
import { SqliteD1 } from "../d1";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memesave-import-"));
  writeFileSync(join(dir, "0001.sql"), "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT);");
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

for (const kind of ["sqlite", "sql"]) {
  it(`imports ${kind}, applies only new migrations and refuses replacement`, async () => {
    const from = join(dir, "source");
    const schema = "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE); INSERT INTO d1_migrations VALUES(1, '0001.sql'); CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO items VALUES(1, 'sample');";
    if (kind === "sqlite") {
      const db = new DatabaseSync(from);
      db.exec(schema);
      db.close();
    } else writeFileSync(from, schema);
    const target = join(dir, "target");
    writeFileSync(join(dir, "0002.sql"), "ALTER TABLE items ADD COLUMN tags TEXT;");
    expect(importDatabase(from, target, dir)).toEqual([
      { table: "d1_migrations", source: 1, imported: 2 },
      { table: "items", source: 1, imported: 1 },
    ]);
    const db = new SqliteD1(target);
    try {
      migrate(db.sqlite, dir);
      expect(await db.prepare("SELECT * FROM items").first()).toEqual({ id: 1, title: "sample", tags: null });
      expect(() => importDatabase(from, target, dir)).toThrow("already exists");
    } finally {
      db.close();
    }
  });
}

it("does not publish a database whose row counts changed", () => {
  const source = join(dir, "dump");
  const target = join(dir, "target");
  writeFileSync(source, "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE); INSERT INTO d1_migrations VALUES(1, '0001.sql'); CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES(1);");
  writeFileSync(join(dir, "0002.sql"), "DELETE FROM items;");
  expect(() => importDatabase(source, target, dir)).toThrow("Row counts differ");
  expect(existsSync(target)).toBe(false);
});
