import { spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import type { Env } from "../src/env";
import { failAnalysis } from "../src/analysis";
import { failExport } from "../src/export";
import { failZip } from "../src/zip";
import { EXIT_RESTART, MAX_RESTARTS } from "../src/job";
import { sign } from "../src/media";
import { requestSignal } from "./request-context";

const hour = 3600_000;
const profiles = {
  zip: { table: "zip_imports", limit: 5, timeout: 4 * hour, fail: failZip },
  export: { table: "exports", limit: 3, timeout: 4 * hour, fail: failExport },
  analysis: { table: "analyses", limit: 3, timeout: 2 * hour, fail: failAnalysis },
};
type Kind = keyof typeof profiles;
type Stored = { kind: Kind; id: string; owner: number; vars: string; attempts: number };
type Exit = { code: number | null; error?: string };
type Child = { process: ChildProcess; done: Promise<Exit>; stop: () => void };
type Paths = { zip: string; analysis: string; thumb: string };

export class Helpers {
  private db: DatabaseSync;
  private running = new Map<string, { child?: Child; job: Stored; done: Promise<void> }>();
  private thumbs = new Map<string, Child>();
  private origin?: string;
  private paused = true;
  private closed = false;

  constructor(path: string, private paths: Paths, private app: () => Env) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS helper_jobs (
        kind TEXT NOT NULL, id TEXT NOT NULL, owner INTEGER NOT NULL, vars TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(kind,id)
      );
    `);
  }

  binding(kind: Kind) {
    return {
      idFromName: (name: string) => name,
      get: () => ({
        run: async (id: string, variables: Record<string, string>) => {
          if (this.closed) throw new Error("Helper supervisor is stopping");
          const row = await this.app().DB.prepare(`SELECT user_id FROM ${profiles[kind].table} WHERE id = ? AND status = 'running'`)
            .bind(id).first<number>("user_id");
          if (row === null) return;
          // Callback credentials can be reproduced from the database ID after restart.
          const { TOKEN: _token, ...vars } = variables;
          this.db.prepare("INSERT OR IGNORE INTO helper_jobs(kind,id,owner,vars) VALUES (?,?,?,?)")
            .run(kind, id, row, JSON.stringify(vars));
          requestSignal.exit(() => this.pump());
        },
      }),
    };
  }

  thumbnails() {
    return {
      idFromName: (name: string) => name,
      get: (name: string) => ({ fetch: (input: string, init: RequestInit) => this.thumbnail(name, input, init) }),
    };
  }

  start(origin: string, paused = false) {
    this.origin = origin;
    this.paused = paused;
    this.pump();
  }

  async stop() {
    this.paused = true;
    for (const { child } of this.running.values()) child?.stop();
    for (const child of this.thumbs.values()) child.stop();
    await Promise.allSettled([...this.running.values()].map(({ done }) => done).concat([...this.thumbs.values()].map(({ done }) => done.then(() => undefined))));
  }

  close() {
    this.closed = true;
    this.db.close();
  }

  private pump() {
    if (this.paused || this.closed || !this.origin) return;
    const queued = this.db.prepare("SELECT kind, id, owner, vars, attempts FROM helper_jobs ORDER BY rowid").all() as Stored[];
    for (const job of queued) {
      const key = `${job.kind}:${job.id}`;
      const active = [...this.running.values()].filter((row) => row.job.kind === job.kind);
      if (this.running.has(key) || active.length >= profiles[job.kind].limit || active.some((row) => row.job.owner === job.owner)) continue;
      const run = { job, child: undefined as Child | undefined, done: Promise.resolve() };
      this.running.set(key, run);
      run.done = this.execute(job, (child) => { run.child = child; }).then(
        () => {
          this.running.delete(key);
          queueMicrotask(() => this.pump());
        },
        (error) => {
          this.running.delete(key);
          console.error("Helper supervisor failed", error);
          const retry = setTimeout(() => this.pump(), 1000);
          retry.unref();
        },
      );
    }
  }

  private async execute(job: Stored, setChild: (child: Child) => void) {
    const { id, kind, attempts } = job;
    const profile = profiles[kind];
    const remove = () => this.db.prepare("DELETE FROM helper_jobs WHERE kind = ? AND id = ?").run(kind, id);
    const failed = async (error: string) => {
      await profile.fail(this.app(), id, error);
      remove();
    };
    const pending = await this.app().DB.prepare(`SELECT 1 FROM ${profile.table} WHERE id = ? AND status = 'running'`).bind(id).first();
    if (!pending) {
      remove();
      return;
    }
    if (this.paused) return;
    if (attempts > MAX_RESTARTS) return failed("Helper restart limit exceeded");
    const vars = JSON.parse(job.vars) as Record<string, string>;
    const api = new URL(vars.API_URL);
    vars.API_URL = this.origin + api.pathname;
    if (vars.ZIP_URL) vars.ZIP_URL = this.origin + new URL(vars.ZIP_URL).pathname;
    vars.TOKEN = await sign(this.app(), `${kind}|${id}`);
    if (this.paused) return;

    this.db.prepare("UPDATE helper_jobs SET attempts = attempts + 1 WHERE kind = ? AND id = ?").run(kind, id);
    const child = launch(kind === "analysis" ? this.paths.analysis : this.paths.zip, vars);
    setChild(child);
    child.process.stdout?.resume();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.stop();
    }, profile.timeout);
    const result = await child.done;
    clearTimeout(timeout);
    if (this.paused) return; // the next process picks up the record
    if (!timedOut && result.code === EXIT_RESTART && attempts < MAX_RESTARTS) return;
    await failed(timedOut ? "Helper timed out" : result.error ?? `Helper exited with code ${result.code}`);
  }

  private async thumbnail(owner: string, input: string, init: RequestInit) {
    if (this.paused || this.thumbs.size >= 20 || this.thumbs.has(owner)) return new Response("Thumbnail service busy", { status: 503 });
    const child = launch(this.paths.thumb, { THUMB_LISTEN: "127.0.0.1:0" });
    this.thumbs.set(owner, child);
    const signal = AbortSignal.timeout(300_000);
    try {
      const lines = createInterface({ input: child.process.stdout! });
      let address: string;
      try {
        address = await Promise.race([
          new Promise<string>((resolve) => lines.once("line", resolve)),
          child.done.then(() => { throw new Error("Thumbnail helper exited"); }),
          new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
        ]);
      } finally { lines.close(); }
      if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error("Invalid thumbnail helper address");
      const res = await fetch(`http://${address}${new URL(input).pathname}`, { ...init, signal, redirect: "error" });
      return new Response(await res.arrayBuffer(), { headers: res.headers, status: res.status });
    } catch (error) {
      console.error("Thumbnail helper failed", error);
      return new Response("Thumbnail helper failed", { status: 503 });
    } finally {
      child.stop();
      await child.done;
      this.thumbs.delete(owner);
    }
  }
}

function launch(binary: string, variables: Record<string, string>): Child {
  const { PATH, LANG, TZ, TMPDIR, SSL_CERT_FILE, SSL_CERT_DIR } = process.env;
  const child = spawn(binary, { env: { PATH, LANG, TZ, TMPDIR, SSL_CERT_FILE, SSL_CERT_DIR, ...variables }, detached: true, stdio: ["ignore", "pipe", "inherit"] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  const done = new Promise<Exit>((resolve) => {
    child.once("error", (error: NodeJS.ErrnoException) => resolve({ code: null, error: `Could not start helper (${error.code ?? "error"})` }));
    child.once("close", (code) => {
      exited = true;
      clearTimeout(timer);
      resolve({ code });
    });
  });
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid || exited) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error("Could not stop helper", error); }
  };
  return {
    process: child, done,
    stop: () => {
      if (exited || timer) return;
      kill("SIGTERM");
      timer = setTimeout(() => kill("SIGKILL"), 5000);
      timer.unref();
    },
  };
}
