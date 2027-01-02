import { DatabaseSync } from "node:sqlite";

export const JOBS_QUEUE = "memesave-jobs";
export const UPLOADS_QUEUE = "memesave-tgupload";
type QueueName = typeof JOBS_QUEUE | typeof UPLOADS_QUEUE;
type Stored = { id: string; created: number; body: string; attempts: number };
type Decision = { ack: true } | { delay: number };

const maxAttempts = 11;
const limits = {
  [JOBS_QUEUE]: { size: 5, concurrency: 30, deadLetter: "memesave-dlq" },
  [UPLOADS_QUEUE]: { size: 1, concurrency: 1, deadLetter: "memesave-tgupload-dlq" },
} as const;

export class SqliteQueue {
  private db: DatabaseSync;
  private active = new Map<Promise<void>, QueueName>();
  private timer?: ReturnType<typeof setTimeout>;
  private consume?: (batch: MessageBatch) => Promise<void> | void;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS queue (
        id TEXT PRIMARY KEY, queue TEXT NOT NULL, created INTEGER NOT NULL, body TEXT NOT NULL,
        due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS queue_due ON queue(queue, running, due);
    `);
    // An interrupted delivery counts as an attempt, so a message that stops the process cannot repeat forever.
    for (const [name, { deadLetter }] of Object.entries(limits)) {
      this.db.prepare("UPDATE queue SET running = 0, queue = iif(attempts >= ?, ?, queue) WHERE queue = ? AND running = 1")
        .run(maxAttempts, deadLetter, name);
    }
  }

  binding<T>(name: QueueName): Queue<T> {
    const metrics = async () => ({ backlogCount: 0, backlogBytes: 0, ...this.db.prepare(`
      SELECT count(*) backlogCount, coalesce(sum(length(CAST(body AS BLOB))), 0) backlogBytes FROM queue WHERE queue = ?
    `).get(name) }) as QueueMetrics;
    const sendBatch = async (messages: Iterable<MessageSendRequest<T>>, options?: QueueSendBatchOptions) => {
      const insert = this.db.prepare("INSERT INTO queue (id, queue, created, body, due) VALUES (?, ?, ?, ?, ?)");
      const now = Date.now();
      this.transaction(() => {
        for (const msg of messages) {
          insert.run(crypto.randomUUID(), name, now, JSON.stringify(msg.body), now + 1000 * (msg.delaySeconds ?? options?.delaySeconds ?? 0));
        }
      });
      this.wake();
      return { metadata: { metrics: await metrics() } };
    };
    return {
      send: (body, options) => sendBatch([{ body, ...options }]),
      sendBatch,
      metrics,
    };
  }

  start(consume: (batch: MessageBatch) => Promise<void> | void) {
    this.consume = consume;
    this.wake();
  }

  async stop() {
    this.consume = undefined;
    clearTimeout(this.timer);
    await Promise.allSettled(this.active.keys());
  }

  close() {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private wake() {
    if (!this.consume) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.pump(), 0);
  }

  private pump() {
    const consume = this.consume;
    if (!consume) return;
    let next = Infinity;
    try {
      for (const name of [JOBS_QUEUE, UPLOADS_QUEUE] as const) {
        const { concurrency, size } = limits[name];
        let active = [...this.active.values()].filter((value) => value === name).length;
        while (active < concurrency) {
          const rows = this.transaction(() => this.db.prepare(`
            UPDATE queue SET running = 1, attempts = attempts + 1 WHERE id IN (
              SELECT id FROM queue WHERE queue = ? AND running = 0 AND due <= ? ORDER BY due, rowid LIMIT ?
            ) RETURNING id, created, body, attempts
          `).all(name, Date.now(), size) as Stored[]);
          if (!rows.length) {
            const row = this.db.prepare("SELECT min(due) AS due FROM queue WHERE queue = ? AND running = 0").get(name);
            if (typeof row?.due === "number") next = Math.min(row.due, next);
            break;
          }
          active++;
          const running = this.deliver(name, rows, consume).catch((error) => console.error("Queue storage error", error));
          this.active.set(running, name);
          void running.then(() => {
            this.active.delete(running);
            this.wake();
          });
        }
      }
    } catch (error) {
      console.error("Queue polling failed", error);
      next = Date.now() + 1000;
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.pump(), Math.max(0, next - Date.now()));
  }

  private async deliver(name: QueueName, rows: Stored[], consume: NonNullable<SqliteQueue["consume"]>) {
    const decisions = new Map<string, Decision>();
    const store = (id: string, value: Decision) => {
      if (!decisions.has(id)) decisions.set(id, value);
    };
    const messages = rows.map((row) => ({
      id: row.id,
      timestamp: new Date(row.created),
      body: JSON.parse(row.body) as unknown,
      attempts: row.attempts,
      ack: () => store(row.id, { ack: true }),
      retry: (opts?: QueueRetryOptions) => store(row.id, { delay: opts?.delaySeconds ?? 0 }),
    }));
    let succeeded = false;
    try {
      await consume({
        queue: name,
        messages,
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        ackAll: () => messages.forEach((msg) => msg.ack()),
        retryAll: (opts) => messages.forEach((msg) => msg.retry(opts)),
      });
      succeeded = true;
    } catch (error) {
      console.error("Queue batch failed", error);
    }
    this.transaction(() => {
      for (const row of rows) {
        const decision = decisions.get(row.id);
        if (decision ? "ack" in decision : succeeded) {
          this.db.prepare("DELETE FROM queue WHERE id = ?").run(row.id);
        } else if (row.attempts >= maxAttempts) {
          this.db.prepare("UPDATE queue SET queue = ?, running = 0 WHERE id = ?").run(limits[name].deadLetter, row.id);
        } else {
          const delay = decision && "delay" in decision ? decision.delay : 30;
          this.db.prepare("UPDATE queue SET running = 0, due = ? WHERE id = ?").run(Date.now() + delay * 1000, row.id);
        }
      }
    });
  }
}
