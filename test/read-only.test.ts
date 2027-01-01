import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

const frozen = { ...env, READ_ONLY: "1" } as Env;
const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

describe("read-only cutover", () => {
  it.each([
    ["POST", "/webhook"], ["POST", "/mcp"], ["POST", "/pay/btcpay"],
    ["POST", "/batch/webhook"], ["GET", "/oauth/authorize"], ["GET", "/oauth/callback"],
    ["GET", "/app/api/search"], ["GET", "/auth/telegram/callback"],
  ])("returns a retryable response for %s %s", async (method, path) => {
    const res = await worker.fetch(new Request("https://example.test" + path, { method }), frozen, ctx);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("60");
  });

  it("serves reads and suspends the queue and cron", async () => {
    const res = await worker.fetch(new Request("https://example.test/openapi.json"), frozen, ctx);
    expect(res.status).toBe(200);
    const retryAll = vi.fn();
    const DB = { prepare: vi.fn() };
    const env = { READ_ONLY: "1", DB } as unknown as Env;
    await worker.queue({ retryAll } as unknown as Parameters<typeof worker.queue>[0], env);
    await worker.scheduled(null as unknown as ScheduledController, env);
    expect(retryAll).toHaveBeenCalledWith({ delaySeconds: 3600 });
    expect(DB.prepare).not.toHaveBeenCalled();
  });
});
