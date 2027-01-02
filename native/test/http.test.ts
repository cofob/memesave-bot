import type { IncomingMessage } from "node:http";
import { expect, it } from "vitest";
import { clientIp, requestUrl } from "../http";

it("only accepts a single client IP from the configured proxy peer", () => {
  const request = (address: string, value: string) => ({
    socket: { remoteAddress: address } as IncomingMessage["socket"],
    headers: { "x-client-ip": value, "cf-connecting-ip": "203.0.113.1" },
  });
  const proxy = { peer: "127.0.0.1", header: "x-client-ip" };
  expect(clientIp(request("::ffff:127.0.0.1", "2001:db8::1"), proxy)).toBe("2001:db8::1");
  expect(clientIp(request("127.0.0.1", "8.8.8.8, 127.0.0.1"), proxy)).toBe("127.0.0.1");
  expect(clientIp(request("127.0.0.2", "8.8.8.8"), proxy)).toBe("127.0.0.2");
  expect(clientIp(request("127.0.0.1", "8.8.8.8"))).toBe("127.0.0.1");
});

it("keeps the configured origin for host-looking request paths", () => {
  const url = requestUrl({ url: "//forged.test/auth" } as IncomingMessage, "https://memesave.test");
  expect(url.origin).toBe("https://memesave.test");
  expect(url.pathname).toBe("//forged.test/auth");
  expect(() => requestUrl({ url: "https://forged.test" } as IncomingMessage, "https://memesave.test")).toThrow();
});
