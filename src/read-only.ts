import type { Env } from "./env";

export const readOnly = (env: Env) => env.READ_ONLY === "1";

export const temporarilyUnavailable = () =>
  new Response("Temporarily read-only", { status: 503, headers: { "Retry-After": "60", "Cache-Control": "no-store" } });

export function freezesRequest(req: Request) {
  if (req.method === "OPTIONS") return false;
  if (req.method !== "GET" && req.method !== "HEAD") return true;
  const { pathname, searchParams } = new URL(req.url);
  // These GETs start OAuth state, spend AI credit or handle container callbacks.
  if (["/oauth/callback", "/oauth/authorize", "/auth/telegram", "/auth/telegram/callback"].includes(pathname)) return true;
  if (pathname.startsWith("/zip/") || pathname.startsWith("/analysis/")) return true;
  if (pathname.startsWith("/export/") && !/^\/export\/[^/]+\/download$/.test(pathname)) return true;
  return (pathname === "/app/api/search" || pathname.startsWith("/app/api/search/")) && !["fts", "regex"].includes(searchParams.get("mode") ?? "");
}
