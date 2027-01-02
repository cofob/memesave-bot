import { expect, it, vi } from "vitest";
import { createPublicFetch, publicAddress } from "../public-fetch";

it("rejects local, special-use, and mapped IPs", async () => {
  for (const ip of ["0.0.0.0", "127.1.2.3", "100.64.0.1", "10.0.0.1", "169.254.169.254", "192.168.0.10", "224.1.1.1",
    "::", "::1", "::ffff:7f00:1", "::ffff:192.168.0.1", "fc00::1", "fe80::1", "ff00::1", "2002:7f00:1::1", "2001:db8::1"]) {
    expect(publicAddress(ip), ip).toBe(false);
  }
  expect(publicAddress("1.1.1.1")).toBe(true);
  expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  const connect = vi.fn();
  const fetch = createPublicFetch(vi.fn(), connect);
  for (const url of ["https://0x7f000001", "http://[::ffff:7f00:1]", "http://gateway.home.arpa", "http://foo.local", "http://a:b@public.test", "file:///etc/passwd"]) {
    await expect(fetch(url)).rejects.toThrow();
  }
  expect(connect).not.toHaveBeenCalled();
});

it("passes the verified address to the transport and rejects a redirect to a private DNS answer", async () => {
  const dns = vi.fn(async (host: string) => [{ address: host === "public.test" ? "1.1.1.1" : "10.0.0.1", family: 4 }]);
  const connect = vi.fn(async () => Response.redirect("https://redirect.test/private"));
  await expect(createPublicFetch(dns, connect)("https://public.test")).rejects.toThrow("public address");
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({ hostname: "public.test" }), expect.anything(), { address: "1.1.1.1", family: 4 });
  expect(dns.mock.calls.flat()).toEqual(["public.test", "redirect.test"]);
});

it("rejects mixed DNS results and strips credentials at an origin change", async () => {
  const both = [{ address: "1.1.1.1", family: 4 }, { address: "127.0.0.1", family: 4 }];
  const connect = vi.fn();
  await expect(createPublicFetch(async () => both, connect)("https://example.test")).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
  connect.mockImplementation((url, opts) => url.hostname === "example.test"
    ? Response.redirect("https://another.test")
    : Response.json({ auth: opts.headers.get("Authorization") }));
  const res = await createPublicFetch(async () => both.slice(0, 1), connect)("https://example.test", { headers: { Authorization: "Basic test" } });
  expect(await res.json()).toEqual({ auth: null });
});
