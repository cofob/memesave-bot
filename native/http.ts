import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { WebSocket, WebSocketServer } from "ws";
import type { Env } from "../src/env";
import { liveTicket } from "../src/live";

type Proxy = { peer: string; header: string };
const limit = 100 * 1024 * 1024;
const ipv4 = (address: string | undefined) => address?.replace(/^::ffff:/i, "");

export function requestUrl(req: IncomingMessage, origin: string) {
  const path = req.url ?? "/";
  if (!path.startsWith("/") || /[\r\n]/.test(path)) throw new Error("Invalid request target");
  return new URL(origin + path);
}

export function clientIp(req: Pick<IncomingMessage, "socket" | "headers">, proxy?: Proxy) {
  const peer = ipv4(req.socket.remoteAddress);
  const forwarded = proxy && peer === ipv4(proxy.peer) ? req.headers[proxy.header] : undefined;
  return typeof forwarded === "string" && isIP(forwarded) ? ipv4(forwarded) : peer;
}

export function fromHttp(req: IncomingMessage, res: ServerResponse, origin: string, proxy?: Proxy) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || /^x-forwarded-|^forwarded$|^cf-connecting-ip$|^x-real-ip$|^host$/i.test(name) || name === proxy?.header) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const ip = clientIp(req, proxy);
  if (ip) headers.set("CF-Connecting-IP", ip);
  const abort = new AbortController();
  res.once("close", () => { if (!res.writableFinished) abort.abort(); });
  if (Number(headers.get("Content-Length")) > limit) throw new RangeError("Request body exceeds limit");
  const method = req.method === "HEAD" ? "GET" : req.method ?? "GET";
  const init: RequestInit & { duplex?: "half" } = { method, headers, signal: abort.signal };
  if (method !== "GET") {
    let count = 0;
    const source = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.body = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        count += chunk.byteLength;
        if (count > limit) throw new RangeError("Request body exceeds limit");
        controller.enqueue(chunk);
      },
    }));
    init.duplex = "half";
  }
  return new Request(requestUrl(req, origin), init);
}

export async function toHttp(response: Response, req: IncomingMessage, res: ServerResponse) {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader("Set-Cookie", cookies);
  if (!response.body || req.method === "HEAD") {
    res.end();
    await response.body?.cancel();
  } else {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), res);
  }
}

const mediaTypes: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  woff2: "font/woff2", png: "image/png", svg: "image/svg+xml",
};

export async function asset(dir: string, path: string, head = false) {
  const name = path === "/" ? "/index.html" : path;
  if (name !== "/index.html" && !/^\/assets\/[\w.-]+$/.test(name)) return null;
  const file = join(dir, name);
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    const type = mediaTypes[name.split(".").pop()!] ?? "application/octet-stream";
    return new Response(head ? null : Readable.toWeb(createReadStream(file)) as unknown as ReadableStream, { headers: {
      "Content-Type": type, "Content-Length": String(info.size),
      "Cache-Control": name === "/index.html" ? "no-cache" : "public, max-age=31536000, immutable",
    } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class LiveHub {
  private server = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  private sockets = new Map<string, Set<WebSocket>>();
  private closing = false;

  binding() {
    return {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        send: async (message: string) => {
          for (const socket of this.sockets.get(id) ?? []) {
            if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 64 * 1024) socket.send(message);
          }
        },
      }),
    };
  }

  attach(server: Server, env: Env, origin: string) {
    server.on("upgrade", async (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      const reject = () => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      try {
        const id = await liveTicket(env, requestUrl(req, origin));
        if (this.closing || !id || (req.headers.origin && req.headers.origin !== origin)) return reject();
        this.server.handleUpgrade(req, socket, head, (ws) => {
          const group = this.sockets.get(id) ?? new Set<WebSocket>();
          this.sockets.set(id, group);
          group.add(ws);
          ws.on("message", (data, binary) => {
            if (!binary && data.toString() === "ping") ws.send("pong");
          });
          ws.on("error", () => ws.terminate());
          ws.once("close", () => {
            group.delete(ws);
            if (!group.size) this.sockets.delete(id);
          });
        });
      } catch {
        reject();
      }
    });
  }

  close() {
    this.closing = true;
    for (const group of this.sockets.values()) for (const ws of group) {
      ws.close(1001, "Server stopping");
      const timeout = setTimeout(() => ws.terminate(), 1000);
      timeout.unref();
      ws.once("close", () => clearTimeout(timeout));
    }
    this.server.close();
  }
}
