import { decrypt } from "../../userkey";
import type { Env } from "../../env";
import { scraperFetch } from "../scraper";
import type { Item, Listing } from "../gallery";
import { LIMITS } from "../../webapp";

// The e621 API of the account sync (src/e621.ts); the links (posts, pools) are listed by the scraper. API: https://e621.net/wiki_pages/2425

const API = "https://e621.net";
const UA = "memesave/1.0 (e621 importer)"; // generic: never user data

interface Variant {
  url?: string | null;
  size?: number;
}
export interface Post {
  id: number;
  rating: "s" | "q" | "e";
  file: Variant & { ext: string };
  sample: { url: string | null; alternates?: { samples?: Record<string, Variant>; variants?: { mp4?: Variant } } };
  tags: Record<string, string[]>;
  pools: number[];
}
export interface Pool {
  id: number;
  name: string;
  category: "series" | "collection";
  post_ids: number[];
}

export class E621Error extends Error {
  constructor(readonly status: number) {
    super(`e621 ${status}`); // "429" in the message makes the queue back off
  }
}

export const basic = (username: string, apiKey: string) => `Basic ${btoa(`${username}:${apiKey}`)}`;

/** Authorization header of the user's connected e621 account, if any. */
export async function e621Auth(env: Env, userId?: number) {
  const acc = userId ? await env.DB.prepare("SELECT username, api_key FROM e621_accounts WHERE user_id = ?").bind(userId).first<{ username: string; api_key: string }>() : null;
  return acc ? basic(acc.username, await decrypt(env.ENCRYPTION_KEY, acc.api_key)) : undefined;
}

// The native process shares the same gap across gallery listings and account sync.
let requestSlot = Promise.resolve();
let lastStart = -Infinity;
async function directGet(env: Env, url: string, headers: HeadersInit) {
  requestSlot = requestSlot.then(async () => {
    const wait = 500 - (performance.now() - lastStart);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastStart = performance.now();
  });
  await requestSlot;
  return (env.PUBLIC_FETCH ?? fetch)(url, { headers, redirect: "error" });
}

/** GET of the e621 API as JSON. Workers share the limit in the scraper; native shares it here. */
export async function e621Get<T>(env: Env, path: string, auth?: string): Promise<T> {
  const url = API + path;
  const headers = { "User-Agent": UA, ...(auth && { Authorization: auth }) };
  const res = await (env.DIRECT_E621 ? directGet(env, url, headers) : scraperFetch(env, url, { headers }));
  if (!res.ok) {
    console.warn("e621", res.status, path, (await res.text()).slice(0, 300));
    throw new E621Error(res.status);
  }
  return res.json<T>();
}

function media(post: Post) {
  const { file, sample } = post;
  if (file.ext === "webm" || file.ext === "mp4") {
    const alternatives = sample.alternates;
    const variants = [file.ext === "mp4" ? file : undefined, alternatives?.variants?.mp4, alternatives?.samples?.["720p"], alternatives?.samples?.["480p"]];
    return variants.find((v) => v?.url && (v.size ?? 0) <= LIMITS.video)?.url;
  }
  if (!["jpg", "png", "gif", "webp"].includes(file.ext)) return;
  return file.url && (file.size ?? 0) <= (file.ext === "gif" ? LIMITS.animation : LIMITS.photo) ? file.url : sample.url;
}

const item = (post: Post, data: unknown): Item[] => {
  const url = media(post);
  return url ? [{
    url, data, porn: post.rating === "e",
    tags: Object.entries(post.tags).flatMap(([group, tags]) => group === "invalid" ? [] : tags),
  }] : [];
};

/** Native e621 listing. The scraper remains the listing adapter for the other gallery sites. */
export async function e621Listing(env: Env, url: URL, auth?: string): Promise<Listing> {
  const match = /^\/(posts|pools)\/(\d+)/.exec(url.pathname);
  if (!match) throw new E621Error(404);
  const [, kind, id] = match;
  const path = `/${kind}/${id}`;
  if (kind === "posts") {
    const { post } = await e621Get<{ post: Post }>(env, path + ".json", auth);
    return { site: "e621", source: API + path, title: null, items: item(post, post) };
  }
  const { post_ids, ...pool } = await e621Get<Pool>(env, path + ".json", auth);
  const order = new Map(post_ids.map((id, index) => [id, index]));
  const posts: Post[] = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ tags: "pool:" + id, limit: "320", page: String(page) });
    const data = await e621Get<{ posts: Post[] }>(env, "/posts.json?" + query, auth);
    posts.push(...data.posts);
    if (data.posts.length < 320) break;
  }
  posts.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return {
    site: "e621", source: API + path, title: pool.name.replaceAll("_", " "),
    items: posts.flatMap((post) => item(post, { ...post, pool })),
  };
}
