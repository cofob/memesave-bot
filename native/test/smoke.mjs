import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

const [arg, image] = process.argv.slice(2);
assert(arg && (arg === "--image" ? image : !image), "Usage: node native/test/smoke.mjs UNPACKED_PATH | --image IMAGE");
const root = arg === "--image" ? process.cwd() : resolve(arg);
const dir = mkdtempSync(join(tmpdir(), "memesave-smoke-"));
const state = join(dir, "state");
const fixture = join(dir, "dump.sql");
const values = {
  PORT: "0", PUBLIC_URL: "https://memesave.test", READ_ONLY: "1",
  ADMIN_ID: "1", BOT_TOKEN: "1:smoke", WEBHOOK_SECRET: "smoke", OPENROUTER_API_KEY: "smoke", ENCRYPTION_KEY: "smoke",
  TG_CLIENT_SECRET: "smoke", SCRAPER_URL: "http://127.0.0.1:1", SCRAPER_API_KEY: "smoke", QDRANT_URL: "http://127.0.0.1:1",
  S3_ENDPOINT: "http://127.0.0.1:1", S3_BUCKET: "smoke", S3_ACCESS_KEY_ID: "smoke", S3_SECRET_ACCESS_KEY: "smoke",
};
const node = process.execPath;
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const container = `memesave-smoke-${dir.split("-").at(-1).toLowerCase()}`;
let child;
let started = false;

async function smoke(origin) {
  let res;
  for (let attempt = 0; attempt < 20; attempt++) {
    res = await fetch(origin + "/healthz", { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (res?.ok) break;
    await sleep(250);
  }
  assert.equal(res?.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
  res = await fetch(origin + "/", { signal: AbortSignal.timeout(2000) });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<!doctype html>/i);
}

try {
  mkdirSync(state);
  const schema = readFileSync(join(root, "migrations", "0001_init.sql"), "utf8");
  writeFileSync(fixture, schema + `
    CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    INSERT INTO d1_migrations VALUES(1, '0001_init.sql');
    INSERT INTO meta VALUES('smoke', 'fixture');
  `);
  if (image) {
    // The test directory is private on the host. The container's numeric user must write the mounted state.
    chmodSync(state, 0o777);
    chmodSync(fixture, 0o644);
    assert.equal(docker("image", "inspect", "--format", "{{.Config.User}}", image), "10001:10001");
    docker("run", "--rm", "--network", "none", "-v", `${state}:/data`, "-v", `${fixture}:/fixture.sql:ro`, image, "import", "/fixture.sql");
    const env = Object.entries({ ...values, PORT: "8080" }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    docker("run", "-d", "--name", container, "-p", "127.0.0.1::8080", "-v", `${state}:/data`, ...env, image);
    started = true;
    await smoke("http://" + docker("port", container, "8080/tcp"));
    docker("stop", "--time", "10", container);
    assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", container), "0");
    console.log("Image size in bytes:", docker("image", "inspect", "--format", "{{.Size}}", image));
  } else {
    const env = { ...process.env, ...values, HOST: "127.0.0.1", STATE_DIR: state };
    execFileSync(node, ["dist/native.mjs", "import", fixture], { cwd: root, env });
    child = spawn(node, ["dist/native.mjs"], { cwd: root, env, stdio: ["ignore", "pipe", "inherit"] });
    const output = createInterface({ input: child.stdout });
    const port = await Promise.race([
      new Promise((resolve) => output.on("line", (line) => {
        const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(line);
        if (match) resolve(match[1]);
      })),
      once(child, "exit").then(([code]) => { throw new Error(`Startup exited with code ${code}`); }),
      sleep(10_000, undefined, { ref: false }).then(() => { throw new Error("Startup timed out"); }),
    ]);
    await smoke("http://127.0.0.1:" + port);
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { assert.deepEqual(await exited, [0, null]); }
    finally { clearTimeout(timer); }
  }
  const db = new DatabaseSync(join(state, "memesave.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'smoke'").get()?.value, "fixture");
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n > 1);
  } finally { db.close(); }
  console.log("Synthetic D1 import, health, web page and SIGTERM passed");
} catch (error) {
  if (started) console.error(docker("logs", container));
  throw error;
} finally {
  if (started) docker("rm", "-f", container);
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  rmSync(dir, { recursive: true, force: true });
}
