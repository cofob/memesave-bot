import { accessSync, constants, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import worker from "../src/index";
import type { Env } from "../src/env";
import { readOnly } from "../src/read-only";
import { SqliteD1 } from "./d1";
import { migrate } from "./migrate";
import { migrations, runImportD1 } from "./import-d1";
import { OAuthStore, runImportKv } from "./kv";
import { Qdrant, qdrantOptions, runImportVectors } from "./qdrant";
import { runCheckObjects } from "./check-objects";
import { S3Bucket, s3Options } from "./s3";
import { JOBS_QUEUE, SqliteQueue, UPLOADS_QUEUE } from "./queue";
import { Helpers } from "./helpers";
import { asset, fromHttp, LiveHub, requestUrl, toHttp } from "./http";
import { requestSignal } from "./request-context";
import { publicFetch, resolvePublic } from "./public-fetch";

const publicBase = (value: string) => {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PUBLIC_URL must be an HTTP(S) origin");
  }
  return url.origin;
};

function settings(values: NodeJS.ProcessEnv) {
  const {
    HOST = "127.0.0.1", PORT = "8080", STATE_DIR = "./state", APP_DIR, HELPERS_DIR,
    PROXY_IP, PROXY_CLIENT_IP_HEADER,
  } = values;
  if (!/^\d+$/.test(PORT) || Number(PORT) > 65535) throw new Error("Invalid PORT");
  if (!!PROXY_IP !== !!PROXY_CLIENT_IP_HEADER || (PROXY_IP && !isIP(PROXY_IP)) ||
      (PROXY_CLIENT_IP_HEADER && (!/^[\w-]+$/.test(PROXY_CLIENT_IP_HEADER) || /^(authorization|cookie|host|connection|content-.*|transfer-encoding)$/i.test(PROXY_CLIENT_IP_HEADER)))) {
    throw new Error("Set both PROXY_IP and PROXY_CLIENT_IP_HEADER to a trusted peer and its single client IP header");
  }
  return {
    host: HOST, port: Number(PORT), state: resolve(STATE_DIR),
    proxy: PROXY_IP && PROXY_CLIENT_IP_HEADER ? { peer: PROXY_IP, header: PROXY_CLIENT_IP_HEADER.toLowerCase() } : undefined,
    assets: APP_DIR ? resolve(APP_DIR) : fileURLToPath(new URL("../app/dist/", import.meta.url).href),
    helpers: HELPERS_DIR ? resolve(HELPERS_DIR) : fileURLToPath(new URL("./helpers/", import.meta.url).href),
  };
}

const required = ["ADMIN_ID", "PUBLIC_URL", "BOT_TOKEN", "WEBHOOK_SECRET", "OPENROUTER_API_KEY", "ENCRYPTION_KEY", "TG_CLIENT_SECRET", "SCRAPER_URL", "SCRAPER_API_KEY"] as const;
const optional = [
  "READ_ONLY", "STORAGE_CHAT_ID", "MEDIA_URL", "BTCPAY_URL", "BTCPAY_STORE_ID", "BTCPAY_API_KEY", "BTCPAY_WEBHOOK_SECRET", "BTCPAY_USDT", "COBALT_URL", "COBALT_API_KEY",
] as const;

const listen = (server: Server, host: string, port: number) => new Promise<number>((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => {
    server.off("error", reject);
    resolve((server.address() as AddressInfo).port);
  });
});

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

function periodic(ms: number, job: () => Promise<unknown>) {
  let stopping = false;
  let timer: ReturnType<typeof setTimeout>;
  let running: Promise<unknown> | undefined;
  const next = () => {
    if (stopping) return;
    timer = setTimeout(() => {
      running = Promise.resolve().then(job).catch((error) => console.error("Scheduled job failed", error)).finally(next);
    }, ms - (Date.now() % ms));
    timer.unref();
  };
  next();
  return async () => {
    stopping = true;
    clearTimeout(timer);
    await running;
  };
}

async function start(values: NodeJS.ProcessEnv) {
  const config = settings(values);
  const env = {} as Env;
  for (const name of required) {
    const value = values[name];
    if (!value) throw new Error(`Set ${name}`);
    env[name] = value;
  }
  for (const name of optional) env[name] = values[name];
  env.PUBLIC_URL = publicBase(env.PUBLIC_URL);
  const s3 = s3Options(values);
  const bucket = new S3Bucket(s3);
  const vectors = new Qdrant(qdrantOptions(values));
  const live = new LiveHub();
  const helperPaths = { zip: join(config.helpers, "zipimport"), analysis: join(config.helpers, "analyze"), thumb: join(config.helpers, "thumb") };
  if (!readOnly(env)) for (const file of Object.values(helperPaths)) accessSync(file, constants.X_OK);
  accessSync(join(config.assets, "index.html"), constants.R_OK);
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const state = (file: string) => join(config.state, file);

  // The runtime and its recovery records belong to one process at a time.
  const lock = new DatabaseSync(state("runtime.lock"), { timeout: 0 });
  try { lock.exec("BEGIN EXCLUSIVE"); }
  catch { throw new Error("STATE_DIR is already in use"); }

  const d1 = new SqliteD1(state("memesave.sqlite"));
  migrate(d1.sqlite, migrations);
  const oauth = new OAuthStore(state("oauth.sqlite"));
  const queue = new SqliteQueue(state("queue.sqlite"));
  const helpers = new Helpers(state("helpers.sqlite"), helperPaths, () => env);
  if (!readOnly(env)) await vectors.initialize();

  Object.assign(env, {
    DB: d1, OAUTH_KV: oauth, VECTORS: vectors, MEDIA: bucket, R2_BUCKET: s3.bucket,
    ZIP: helpers.binding("zip"), EXPORT: helpers.binding("export"), ANALYZE: helpers.binding("analysis"),
    LIVE: live.binding(), THUMB: helpers.thumbnails(),
    JOBS: queue.binding(JOBS_QUEUE), UPLOADS: queue.binding(UPLOADS_QUEUE),
    PUBLIC_FETCH: publicFetch, CHECK_PUBLIC_URL: (url: URL) => resolvePublic(url, undefined, AbortSignal.timeout(10_000)), DIRECT_E621: true,
    PRESIGN_MEDIA: bucket.presign.bind(bucket), STREAM_MEDIA: bucket.streamMedia.bind(bucket),
  });

  const pending = new Set<Promise<unknown>>();
  const waitUntil = (task: Promise<unknown>) => {
    const observed = Promise.resolve(task).catch((error) => console.error("Background request failed", error));
    pending.add(observed);
    void observed.then(() => pending.delete(observed));
  };
  const ctx = { waitUntil, passThroughOnException() {}, props: {} } as ExecutionContext;
  let stopping = false;
  const callback = /^\/(?:zip|export|analysis)\/[^/]+\//;
  const download = /^\/export\/[^/]+\/download$/;
  const response = async (req: IncomingMessage, res: ServerResponse, internal: boolean) => {
    const url = requestUrl(req, env.PUBLIC_URL);
    if (internal ? !callback.test(url.pathname) : callback.test(url.pathname) && !download.test(url.pathname)) {
      return new Response("Not found", { status: 404 });
    }
    if (!internal && stopping) return new Response("Server stopping", { status: 503, headers: { "Retry-After": "30" } });
    if (!internal && (req.method === "GET" || req.method === "HEAD")) {
      if (url.pathname === "/healthz") return Response.json({ status: "ok" });
      const file = await asset(config.assets, url.pathname, req.method === "HEAD");
      if (file) return file;
    }
    const request = fromHttp(req, res, env.PUBLIC_URL, internal ? undefined : config.proxy) as Parameters<typeof worker.fetch>[0];
    // Only reads stop with the client. A write and its background work must finish.
    return request.method === "GET" ? requestSignal.run(request.signal, () => worker.fetch(request, env, ctx)) : worker.fetch(request, env, ctx);
  };
  const handler = (internal: boolean) => async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await toHttp(await response(req, res, internal), req, res);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      console.error("HTTP request failed", error instanceof RangeError ? error.message : (error as Error).name);
      res.statusCode = error instanceof RangeError ? 413 : 500;
      res.end(error instanceof RangeError ? "Request body too large" : "Internal server error");
    }
  };

  const main = createServer(handler(false));
  const local = createServer(handler(true));
  live.attach(main, env, env.PUBLIC_URL);
  const localPort = await listen(local, "127.0.0.1", 0);
  const port = await listen(main, config.host, config.port);
  console.log(`Listening on ${config.host}:${port}`);
  helpers.start(`http://127.0.0.1:${localPort}`, readOnly(env));
  if (!readOnly(env)) queue.start((batch) => requestSignal.exit(() => worker.queue(batch as Parameters<typeof worker.queue>[0], env)));

  const crons = readOnly(env) ? [] : [
    periodic(15 * 60_000, () => worker.scheduled({ cron: "*/15 * * * *", scheduledTime: Date.now() } as ScheduledController, env)),
    periodic(60 * 60_000, async () => {
      oauth.prune();
      await bucket.expireTemporary();
    }),
  ];

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => {
      console.error("Shutdown exceeded 90 seconds; pending jobs will recover on restart");
      process.exit(1);
    }, 90_000);
    force.unref();
    live.close();
    try {
      await Promise.all([closeServer(main), queue.stop(), helpers.stop(), ...crons.map((stop) => stop())]);
      await closeServer(local);
      while (pending.size) await Promise.all(pending);
      helpers.close();
      queue.close();
      oauth.close();
      d1.close();
      lock.close();
    } finally { clearTimeout(force); }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => { void shutdown().catch((error) => { console.error("Shutdown failed", error); process.exitCode = 1; }); });
  }
}

const [command = "serve", ...args] = process.argv.slice(2);
if (command === "serve" && !args.length) {
  start(process.env).catch((error) => {
    console.error("Startup failed:", (error as Error).message);
    process.exit(1);
  });
} else if (command === "import" || command === "import-kv") {
  const run = command === "import" ? runImportD1 : runImportKv;
  if (args.length === 1) {
    const dir = resolve(process.env.STATE_DIR ?? "./state");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    args.push(join(dir, command === "import" ? "memesave.sqlite" : "oauth.sqlite"));
  }
  run(args);
} else if (command === "import-vectors") await runImportVectors(args);
else if (command === "check-objects") await runCheckObjects(args);
else {
  console.error("Usage: node dist/native.mjs [serve | import | import-kv | import-vectors | check-objects]");
  process.exitCode = 1;
}
