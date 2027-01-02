import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";

const blocked = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(ip, bits, "ipv4");
blocked.addAddress("168.63.129.16", "ipv4");
for (const [ip, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blocked.addSubnet(ip, bits, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && !address.includes("%") && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

type Address = { address: string; family: number };
type Resolve = (hostname: string) => Promise<Address[]>;
const resolve: Resolve = (hostname) => lookup(hostname, { all: true });

export async function resolvePublic(url: URL, dns: Resolve = resolve, signal?: AbortSignal) {
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid public URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (!family && (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|home\.arpa)\.?$/i.test(host))) {
    throw new Error("URL must resolve to a public address");
  }
  signal?.throwIfAborted();
  const addresses = family ? [{ address: host, family }] : await dns(host);
  signal?.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new Error("URL must resolve to a public address");
  return addresses[0];
}

type Transport = (url: URL, init: RequestInit, address: Address) => Promise<Response>;
const connect: Transport = async (url, init, { address, family }) => {
  const dispatcher = new Agent({
    connect: {
      lookup: (_host, options, callback) => {
        if (typeof options === "object" && options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
    },
  });
  const request = { ...init, dispatcher };
  try {
    return await globalThis.fetch(url, request);
  } finally {
    // close waits for the response stream. Keep each connection bound to the address checked for this hop.
    void dispatcher.close().catch(() => undefined);
  }
};

const redirects = new Set([301, 302, 303, 307, 308]);
const maxBytes = 64 * 1024 * 1024;

export function createPublicFetch(dns: Resolve = resolve, transport: Transport = connect): typeof fetch {
  return async (input, init) => {
    const original = new Request(input, init);
    const signal = AbortSignal.any([original.signal, AbortSignal.timeout(60_000)]);
    let url = new URL(original.url);
    const headers = new Headers(original.headers);
    headers.delete("Host");
    if (!["GET", "HEAD"].includes(original.method)) throw new Error("Unsupported public fetch method");
    for (let hop = 0; hop <= 10; hop++) {
      const address = await resolvePublic(url, dns, signal);
      const response = await transport(url, { method: original.method, headers, signal, redirect: "manual", cache: original.cache }, address);
      const location = response.headers.get("Location");
      if (location && redirects.has(response.status) && original.redirect !== "manual") {
        await response.body?.cancel();
        if (original.redirect === "error" || hop === 10) throw new Error("Public URL redirected");
        const next = new URL(location, url);
        if (next.origin !== url.origin) for (const header of ["Authorization", "Proxy-Authorization", "Cookie", "Referer"]) headers.delete(header);
        url = next;
        continue;
      }
      if (!response.body) return response;
      if (Number(response.headers.get("Content-Length")) > maxBytes) {
        await response.body.cancel();
        throw new Error("Public response is too large");
      }
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > maxBytes) throw new Error("Public response is too large");
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    throw new Error("Public URL redirected");
  };
}

export const publicFetch = createPublicFetch();
