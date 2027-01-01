import { existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { importD1 } from "./migrate.ts";

export const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));

export function importDatabase(source: string, destination: string, dir = migrations) {
  const target = resolve(destination);
  if (["", "-wal", "-shm", "-journal"].some((suffix) => existsSync(target + suffix))) {
    throw new Error("Target database already exists");
  }
  const staging = mkdtempSync(join(dirname(target), ".d1-import-"));
  try {
    const database = join(staging, "database");
    const report = importD1(source, database, dir);
    // A hard link publishes atomically without replacing a target created during the import.
    linkSync(database, target);
    return report;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [source, target, ...rest] = process.argv.slice(2);
  if (!source || !target || rest.length) {
    console.error("Usage: node native/import-d1.ts SOURCE TARGET");
    process.exitCode = 1;
  } else {
    try {
      const report = importDatabase(source, target);
      console.log(`Imported ${report.length} tables, ${report.reduce((n, row) => n + row.imported, 0)} rows. Counts, integrity and foreign keys checked.`);
    } catch (error) {
      // SQLite errors from dumps can include source data.
      console.error("D1 import failed:", error instanceof Error && !("errcode" in error) ? error.message : "SQLite could not read or validate the export");
      process.exitCode = 1;
    }
  }
}
