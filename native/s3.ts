import { createHash } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { AwsClient } from "aws4fetch";
import { requestSignal } from "./request-context.ts";

type Body = ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob;
type Options = { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string };

export const s3Options = (env: NodeJS.ProcessEnv): Options => {
  const { S3_ENDPOINT, S3_BUCKET, S3_REGION = "us-east-1", S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) throw new Error("Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
  return { endpoint: S3_ENDPOINT, bucket: S3_BUCKET, region: S3_REGION, accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY };
};

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) => s.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity: string) =>
  entities[entity] ?? String.fromCodePoint(entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))));
const encode = (s: string) => s.replace(/[&<>"']/g, (c) => `&${Object.keys(entities).find((key) => entities[key] === c)};`);
const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]);
const field = (xml: string, tag: string) => decode(blocks(xml, tag)[0] ?? "");
const unquote = (v: string) => v.replace(/^"|"$/g, "");
const urlKey = (xml: string, tag: string, urlEncoded: boolean) => {
  const key = field(xml, tag);
  return urlEncoded ? decodeURIComponent(key) : key;
};

const metadataHeaders = (options?: { httpMetadata?: R2HTTPMetadata | Headers }) => {
  const meta = options?.httpMetadata;
  if (meta instanceof Headers) return new Headers(meta);
  const headers = new Headers();
  const names = { contentType: "Content-Type", contentLanguage: "Content-Language", contentDisposition: "Content-Disposition",
    contentEncoding: "Content-Encoding", cacheControl: "Cache-Control" } as const;
  for (const [k, h] of Object.entries(names)) {
    const value = meta?.[k as keyof typeof names];
    if (value) headers.set(h, value);
  }
  if (meta?.cacheExpiry) headers.set("Expires", meta.cacheExpiry.toUTCString());
  return headers;
};

function object(response: Response, key: string, sourceSize?: number) {
  const get = (name: string) => response.headers.get(name) ?? undefined;
  const httpEtag = get("etag") ?? "";
  return {
    key,
    size: sourceSize ?? Number(get("content-length")),
    etag: unquote(httpEtag),
    httpEtag,
    uploaded: new Date(get("last-modified") ?? Date.now()),
    httpMetadata: {
      contentType: get("content-type"),
      contentLanguage: get("content-language"),
      contentDisposition: get("content-disposition"),
      contentEncoding: get("content-encoding"),
      cacheControl: get("cache-control"),
    },
  };
}

export class S3Bucket {
  private base: string;
  private signer: AwsClient;
  private transport: typeof fetch;

  constructor(options: Options, transport = globalThis.fetch) {
    this.transport = transport;
    const endpoint = new URL(options.endpoint);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("Invalid S3_ENDPOINT");
    }
    this.base = `${endpoint.href.replace(/\/$/, "")}/${encodeURIComponent(options.bucket)}`;
    this.signer = new AwsClient({ ...options, service: "s3" });
  }

  private url(key?: string, params = {}) {
    // All application-generated keys contain ordinary path segments.
    if (key?.split("/").some((part) => part === "." || part === "..")) throw new Error("Unsupported S3 key");
    const url = new URL(key === undefined ? this.base : `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`);
    url.search = new URLSearchParams(params).toString();
    return url;
  }

  private async request(method: string, key?: string, params?: Record<string, string>, headers?: Headers, body?: BodyInit, absent = false, rangeError = false) {
    const signed = await this.signer.sign(this.url(key, params), { method, headers, body });
    const timeout = AbortSignal.timeout(300_000);
    const inbound = requestSignal.getStore();
    const res = await this.transport(signed, { redirect: "error", signal: inbound ? AbortSignal.any([inbound, timeout]) : timeout });
    if (res.ok || (rangeError && res.status === 416)) return res;
    await res.body?.cancel();
    if (absent && res.status === 404) return null;
    throw new Error(`S3 ${method} failed (HTTP ${res.status})`);
  }

  async presign(key: string, ttl: number) {
    const url = this.url(key, { "X-Amz-Expires": String(Math.min(ttl, 7 * 86400)) });
    return (await this.signer.sign(url, { aws: { signQuery: true } })).url;
  }

  async get(key: string, range?: string) {
    const response = await this.request("GET", key, undefined, range ? new Headers({ Range: range }) : undefined, undefined, true);
    if (!response) return null;
    return {
      ...object(response, key),
      body: response.body!,
      arrayBuffer: () => response.arrayBuffer(),
      text: () => response.text(),
      json: <T>() => response.json() as Promise<T>,
      range: response.headers.get("content-range"),
    };
  }

  async streamMedia(req: Request, key: string, headers: Headers) {
    const range = req.headers.get("Range");
    const partial = range && /^bytes=(?:\d+-\d*|-\d+)$/.test(range) && !req.headers.has("If-Range");
    const upstream = await this.request("GET", key, undefined, partial ? new Headers({ Range: range }) : undefined, undefined, true, true);
    if (!upstream) return null;
    const out = new Headers(headers);
    const type = upstream.headers.get("Content-Type");
    if (type) out.set("Content-Type", type);
    out.set("Accept-Ranges", "bytes");
    for (const header of ["Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
      const value = upstream.headers.get(header);
      if (value) out.set(header, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  }

  async head(key: string) {
    const res = await this.request("HEAD", key, undefined, undefined, undefined, true);
    return res && object(res, key);
  }

  private async upload(key: string, value: Body, headers: Headers, query?: Record<string, string>): Promise<ReturnType<typeof object>> {
    if (value instanceof ReadableStream) {
      // S3 needs a length for an unsigned payload. Spool streams without buffering large parts in RAM.
      const dir = await mkdtemp(join(tmpdir(), "memesave-s3-"));
      try {
        const path = join(dir, "part");
        await pipeline(Readable.fromWeb(value as unknown as NodeReadableStream), createWriteStream(path));
        return await this.upload(key, await openAsBlob(path), headers, query);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const body = value === null ? new Uint8Array() : typeof value === "string" ? new TextEncoder().encode(value) : value;
    const size = body instanceof Blob ? body.size : body.byteLength;
    headers.set("Content-Length", String(size));
    const res = (await this.request("PUT", key, query, headers, body as BodyInit))!;
    await res.body?.cancel();
    return object(res, key, size);
  }

  async put(key: string, value: Body, options?: R2PutOptions) {
    return this.upload(key, value, metadataHeaders(options));
  }

  async delete(keys: string | string[]) {
    if (typeof keys === "string") {
      await this.request("DELETE", keys, undefined, undefined, undefined, true);
      return;
    }
    for (let i = 0; i < keys.length; i += 1000) {
      const body = `<Delete>${keys.slice(i, i + 1000).map((key) => `<Object><Key>${encode(key)}</Key></Object>`).join("")}<Quiet>true</Quiet></Delete>`;
      const headers = new Headers({
        "Content-Type": "application/xml",
        "Content-MD5": createHash("md5").update(body).digest("base64"),
      });
      const res = (await this.request("POST", undefined, { delete: "" }, headers, body))!;
      if (/<Error[>\s]/.test(await res.text())) throw new Error("S3 could not delete all requested objects");
    }
  }

  async list(options: R2ListOptions = {}) {
    const params: Record<string, string> = { "list-type": "2", "encoding-type": "url", "max-keys": String(options.limit ?? 1000) };
    if (options.prefix) params.prefix = options.prefix;
    if (options.cursor) params["continuation-token"] = options.cursor;
    const xml = await (await this.request("GET", undefined, params))!.text();
    if (!/<ListBucketResult[>\s]/.test(xml)) throw new Error("Invalid S3 object listing");
    const encoded = field(xml, "EncodingType") === "url";
    const objects = blocks(xml, "Contents").map((value) => ({
      key: urlKey(value, "Key", encoded), size: Number(field(value, "Size")),
      etag: unquote(field(value, "ETag")), uploaded: new Date(field(value, "LastModified")),
    }));
    const cursor = field(xml, "NextContinuationToken");
    if (field(xml, "IsTruncated") === "true" && (!cursor || cursor === options.cursor)) throw new Error("Missing S3 continuation token");
    return { objects, truncated: !!cursor, cursor };
  }

  async createMultipartUpload(key: string, options?: R2MultipartOptions) {
    const res = (await this.request("POST", key, { uploads: "" }, metadataHeaders(options)))!;
    const uploadId = field(await res.text(), "UploadId");
    if (!uploadId) throw new Error("S3 did not return a multipart upload ID");
    return this.resumeMultipartUpload(key, uploadId);
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      key,
      uploadId,
      uploadPart: async (partNumber: number, value: Body) => {
        const { etag } = await this.upload(key, value, new Headers(), { uploadId, partNumber: String(partNumber) });
        if (!etag) throw new Error("S3 did not return a multipart ETag");
        return { partNumber, etag };
      },
      abort: async () => {
        await this.request("DELETE", key, { uploadId }, undefined, undefined, true);
      },
      complete: async (uploadedParts: R2UploadedPart[]) => {
        const parts = [...uploadedParts].sort((a, b) => a.partNumber - b.partNumber);
        const body = `<CompleteMultipartUpload>${parts.map(({ partNumber, etag }) =>
          `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${encode(unquote(etag))}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
        const res = (await this.request("POST", key, { uploadId }, new Headers({ "Content-Type": "application/xml" }), body))!;
        const xml = await res.text();
        if (!/<CompleteMultipartUploadResult[>\s]/.test(xml) || /<Error[>\s]/.test(xml)) throw new Error("S3 multipart completion failed");
        return object(res, key);
      },
    };
  }

  async expireTemporary(now = Date.now()) {
    const cutoff = now - 7 * 86400_000;
    const oldKeys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.list({ prefix: "tmp/", cursor });
      for (const o of page.objects) if (o.key.startsWith("tmp/") && o.uploaded.getTime() < cutoff) oldKeys.push(o.key);
      cursor = page.cursor;
    } while (cursor);
    await this.delete(oldKeys);

    const uploads: { key: string; id: string }[] = [];
    const params: Record<string, string> = { uploads: "", prefix: "tmp/", "encoding-type": "url" };
    for (;;) {
      const res = (await this.request("GET", undefined, params))!;
      const xml = await res.text();
      if (!/<ListMultipartUploadsResult[>\s]/.test(xml)) throw new Error("Invalid S3 multipart listing");
      const encoded = field(xml, "EncodingType") === "url";
      for (const entry of blocks(xml, "Upload")) {
        const key = urlKey(entry, "Key", encoded);
        const id = field(entry, "UploadId");
        if (key.startsWith("tmp/") && id && Date.parse(field(entry, "Initiated")) < cutoff) uploads.push({ key, id });
      }
      if (field(xml, "IsTruncated") !== "true") break;
      const key = urlKey(xml, "NextKeyMarker", encoded);
      const id = field(xml, "NextUploadIdMarker");
      if (!key || (key === params["key-marker"] && id === params["upload-id-marker"])) throw new Error("Missing S3 multipart continuation marker");
      params["key-marker"] = key;
      params["upload-id-marker"] = id;
    }
    for (const { key, id } of uploads) await this.resumeMultipartUpload(key, id).abort();
  }
}
