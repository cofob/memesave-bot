// D1Database over node:sqlite, so the same code runs on Cloudflare and on a plain server.
import { DatabaseSync, type StatementSync } from "node:sqlite";

type Row = Record<string, unknown>;

const toSql = (value: unknown) => {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${String(value)}'`);
};
const fromSql = (value: unknown) =>
  typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? Array.from(value) : value;

const COUNTERS = "SELECT total_changes(), last_insert_rowid()";

const CONSTRAINTS: Record<number, string> = {
  275: "CHECK", 787: "FOREIGNKEY", 1299: "NOTNULL", 1555: "PRIMARYKEY", 1811: "TRIGGER", 2067: "UNIQUE", 2579: "ROWID",
};
/** Keeps the messages of D1, because callers match on them. */
const d1Error = (error: unknown) => {
  const { message, errcode } = error as Error & { errcode?: number };
  if (errcode === 25) return new Error("D1_ERROR: Wrong number of parameter bindings for SQL query.", { cause: error });
  const constraint = errcode && CONSTRAINTS[errcode];
  const suffix = constraint ? `: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_${constraint})` : ": SQLITE_ERROR";
  return new Error(`D1_ERROR: ${message}${suffix}`, { cause: error });
};

class Statement {
  #db: SqliteD1;
  #sql: string;
  #params: ReturnType<typeof toSql>[];

  constructor(db: SqliteD1, sql: string, params: ReturnType<typeof toSql>[] = []) {
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]) {
    return new Statement(this.#db, this.#sql, values.map(toSql));
  }

  /** Synchronous, so statements of a batch cannot interleave with other requests. */
  execute(): { columns: string[]; rows: unknown[][]; meta: Row } {
    const started = performance.now();
    const [[before]] = this.#db.query(COUNTERS);
    const { columns, rows } = this.#run();
    const [[after, lastRowId]] = this.#db.query(COUNTERS);
    // Like D1, this includes the rows that triggers and cascades change.
    const changes = (after as number) - (before as number);
    return {
      columns,
      rows,
      meta: {
        duration: performance.now() - started,
        changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        rows_read: rows.length,
        rows_written: changes,
        size_after: 0,
      },
    };
  }

  #run() {
    try {
      const statement = this.#db.statement(this.#sql);
      const columns = statement.columns().map((column) => column.name);
      const rows = (statement.all(...this.#params) as unknown as unknown[][]).map((row) => row.map(fromSql));
      return { columns, rows };
    } catch (error) {
      throw d1Error(error);
    }
  }

  result() {
    const { columns, rows, meta } = this.execute();
    return { success: true as const, results: rows.map((row) => toObject(columns, row)), meta };
  }

  async all() {
    return this.result();
  }

  async run() {
    return this.result();
  }

  async first(column?: string) {
    const { columns, rows } = this.execute();
    if (!rows.length) return null;
    const row = toObject(columns, rows[0]);
    if (column === undefined) return row;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return row[column];
  }

  async raw(options?: { columnNames?: boolean }) {
    const { columns, rows } = this.execute();
    return options?.columnNames ? [columns, ...rows] : rows;
  }
}

const toObject = (columns: string[], row: unknown[]): Row =>
  Object.fromEntries(columns.map((name, index) => [name, row[index]]));

export class SqliteD1 {
  sqlite: DatabaseSync;
  #cache = new Map<string, StatementSync>();

  constructor(path: string) {
    this.sqlite = new DatabaseSync(path, { timeout: 5000, enableDoubleQuotedStringLiterals: true });
    this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
  }

  statement(sql: string) {
    let statement = this.#cache.get(sql);
    if (!statement) {
      if (this.#cache.size >= 500) this.#cache.clear();
      statement = this.sqlite.prepare(sql);
      statement.setReadBigInts(true);
      statement.setReturnArrays(true);
      this.#cache.set(sql, statement);
    }
    return statement;
  }

  query(sql: string) {
    return (this.statement(sql).all() as unknown as unknown[][]).map((row) => row.map(fromSql));
  }

  prepare(sql: string) {
    return new Statement(this, sql);
  }

  async batch(statements: Statement[]) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map((statement) => statement.result());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  async exec(sql: string) {
    const started = performance.now();
    this.sqlite.exec(sql);
    return { count: sql.split("\n").filter((line) => line.trim()).length, duration: performance.now() - started };
  }

  close() {
    this.#cache.clear();
    this.sqlite.close();
  }
}
